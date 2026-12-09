import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, type AuditEventDto, type Page } from '@forgeops/contracts';
import { AuditService } from '../../src/modules/audit/audit.service';
import { createUser, login, resetDatabase, startTestApp, TEST_WORKSPACE_ID, type Session, type TestContext } from '../support/test-app';

describe('Feature 11 — audit API', () => {
  let ctx: TestContext;
  let ownerId: string;
  let owner: Session;

  beforeAll(async () => {
    ctx = await startTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.pool);
    ownerId = (await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER', displayName: 'Olivia Owner' })).id;
    await createUser(ctx.pool, { email: 'op@example.test', role: 'OPERATOR' });
    owner = await login(ctx.app, 'owner@example.test');
  });

  async function seed(rows: Array<{ at: string; action: string; actorId?: string | null; targetType?: string; targetId?: string; severity?: string }>) {
    for (const r of rows) {
      await ctx.pool.query(
        `insert into audit_events (occurred_at, actor_id, actor_name, action, target_type, target_id, severity, workspace_id)
         values ($1, $2, 'Seed', $3, $4, $5, $6, $7)`,
        [r.at, r.actorId ?? null, r.action, r.targetType ?? 'workflow', r.targetId ?? null, r.severity ?? 'info', TEST_WORKSPACE_ID],
      );
    }
  }

  it('is Owner only: Operator gets 403, anonymous gets 401', async () => {
    const op = await login(ctx.app, 'op@example.test');
    const res = await op.agent.get('/api/v1/audit-events');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
    expect((await request(ctx.app.getHttpServer()).get('/api/v1/audit-events')).status).toBe(401);
  });

  it('exposes no update or delete endpoint', async () => {
    const { rows } = await ctx.pool.query<{ id: string }>(`select id from audit_events limit 1`);
    const id = rows[0]!.id;
    for (const res of [
      await owner.agent.delete(`/api/v1/audit-events/${id}`).set(CSRF_HEADER, owner.csrf),
      await owner.agent.patch(`/api/v1/audit-events/${id}`).set(CSRF_HEADER, owner.csrf).send({ action: 'x' }),
      await owner.agent.put(`/api/v1/audit-events/${id}`).set(CSRF_HEADER, owner.csrf).send({ action: 'x' }),
      await owner.agent.post('/api/v1/audit-events').set(CSRF_HEADER, owner.csrf).send({ action: 'x' }),
      await owner.agent.delete('/api/v1/audit-events').set(CSRF_HEADER, owner.csrf),
    ]) {
      expect(res.status).toBe(404);
    }
  });

  it('rejects direct SQL UPDATE and DELETE (append-only trigger)', async () => {
    const before = (await ctx.pool.query(`select count(*)::int as n from audit_events`)).rows[0].n as number;
    expect(before).toBeGreaterThan(0);
    await expect(ctx.pool.query(`update audit_events set action = 'tampered'`)).rejects.toThrow(/append-only/);
    await expect(ctx.pool.query(`delete from audit_events`)).rejects.toThrow(/append-only/);
    const after = await ctx.pool.query(`select count(*)::int as n, count(*) filter (where action = 'tampered')::int as t from audit_events`);
    expect(after.rows[0]).toEqual({ n: before, t: 0 });
  });

  it('returns newest first with pagination', async () => {
    await resetDatabase(ctx.pool);
    await seed([
      { at: '2026-01-01T00:00:00Z', action: 'a.one' },
      { at: '2026-01-03T00:00:00Z', action: 'a.three' },
      { at: '2026-01-02T00:00:00Z', action: 'a.two' },
    ]);
    ownerId = (await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER' })).id;
    owner = await login(ctx.app, 'owner@example.test'); // records auth.login "now"
    const all = (await owner.agent.get('/api/v1/audit-events?pageSize=10').expect(200)).body as Page<AuditEventDto>;
    expect(all.items.map((e) => e.action)).toEqual(['auth.login', 'a.three', 'a.two', 'a.one']);
    expect(all.total).toBe(4);
    const p2 = (await owner.agent.get('/api/v1/audit-events?page=2&pageSize=3').expect(200)).body as Page<AuditEventDto>;
    expect(p2).toMatchObject({ page: 2, pageSize: 3, total: 4 });
    expect(p2.items.map((e) => e.action)).toEqual(['a.one']);
    const beyond = (await owner.agent.get('/api/v1/audit-events?page=9&pageSize=3').expect(200)).body as Page<AuditEventDto>;
    expect(beyond.items).toEqual([]);
  });

  it('filters by action, actor, target, severity and date range', async () => {
    const otherActor = '11111111-1111-4111-8111-111111111111';
    await seed([
      { at: '2026-02-01T10:00:00Z', action: 'workflow.published', actorId: otherActor, targetType: 'workflow', targetId: 'wf-1' },
      { at: '2026-02-02T10:00:00Z', action: 'workflow.archived', actorId: otherActor, targetType: 'workflow', targetId: 'wf-2' },
      { at: '2026-02-03T10:00:00Z', action: 'member.deactivated', actorId: ownerId, targetType: 'user', targetId: 'u-1', severity: 'security' },
    ]);
    const get = async (qs: string) => ((await owner.agent.get(`/api/v1/audit-events?${qs}`).expect(200)).body as Page<AuditEventDto>).items;

    expect((await get('action=workflow.published')).map((e) => e.targetId)).toEqual(['wf-1']);
    expect((await get(`actorId=${otherActor}`)).map((e) => e.targetId)).toEqual(['wf-2', 'wf-1']);
    expect((await get('targetType=workflow&targetId=wf-2')).map((e) => e.action)).toEqual(['workflow.archived']);
    expect((await get('targetType=user&severity=security')).map((e) => e.action)).toEqual(['member.deactivated']);
    expect((await get('from=2026-02-02T00:00:00Z&to=2026-02-02T23:59:59Z')).map((e) => e.targetId)).toEqual(['wf-2']);
    expect((await get('from=2026-02-02T10:00:00Z')).map((e) => e.action)).toContain('workflow.archived');
    expect((await get('to=2026-02-01T10:00:00Z')).map((e) => e.targetId)).toEqual(['wf-1']);
    expect(await get('action=does.not.exist')).toEqual([]);
  });

  it('rejects invalid filters with 400', async () => {
    for (const qs of ['actorId=not-a-uuid', 'from=yesterday', 'severity=critical', 'pageSize=500', 'from=2026-02-03T00:00:00Z&to=2026-02-01T00:00:00Z']) {
      const res = await owner.agent.get(`/api/v1/audit-events?${qs}`);
      expect(res.status, qs).toBe(400);
      expect(res.body.code).toBe('VALIDATION_FAILED');
    }
  });

  it('redacts sensitive metadata keys and never returns secrets', async () => {
    await ctx.app.get(AuditService).record({
      workspaceId: TEST_WORKSPACE_ID,
      actor: { id: ownerId, name: 'Olivia Owner' },
      action: 'test.sensitive',
      targetType: 'test',
      metadata: { password: 'hunter2-hunter2', apiToken: 'tok-123', nested: { clientSecret: 's3cr3t', ok: 'visible' }, note: 'kept' },
    });
    const res = await owner.agent.get('/api/v1/audit-events?action=test.sensitive').expect(200);
    const event = (res.body as Page<AuditEventDto>).items[0]!;
    expect(event.metadata).toEqual({ password: '[redacted]', apiToken: '[redacted]', nested: { clientSecret: '[redacted]', ok: 'visible' }, note: 'kept' });
    const raw = JSON.stringify(res.body);
    for (const secret of ['hunter2-hunter2', 'tok-123', 's3cr3t']) expect(raw).not.toContain(secret);
  });

  it('records member changes made through the API with actor and target', async () => {
    const created = await owner.agent
      .post('/api/v1/members')
      .set(CSRF_HEADER, owner.csrf)
      .send({ email: 'new@example.test', displayName: 'New', role: 'OPERATOR', initialPassword: 'long-enough-password' })
      .expect(201);
    const items = ((await owner.agent.get(`/api/v1/audit-events?targetId=${created.body.id}`).expect(200)).body as Page<AuditEventDto>).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ action: 'member.created', actorId: ownerId, actorName: 'Olivia Owner', targetType: 'user' });
    expect(JSON.stringify(items)).not.toContain('long-enough-password');
  });
});
