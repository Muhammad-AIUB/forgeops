import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, type MeDto } from '@forgeops/contracts';
import { anonymous, createUser, login, resetDatabase, startTestApp, TEST_PASSWORD, type TestContext } from '../support/test-app';

/**
 * ADR-027: self-service sign-up creates one account, one new workspace with that account as its Owner, and a
 * session, all in one transaction. It never joins or reveals an existing workspace.
 */
describe('self-service sign-up (ADR-027)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await startTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.pool);
  });

  const count = async (table: string): Promise<number> =>
    (await ctx.pool.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;

  async function signup(body: Record<string, unknown>) {
    const { agent, csrf } = await anonymous(ctx.app);
    const res = await agent.post('/api/v1/auth/signup').set(CSRF_HEADER, csrf).send(body);
    return { agent, csrf, res };
  }

  it('creates the account, a personal workspace with the user as Owner, and signs the user in', async () => {
    const { agent, res } = await signup({ email: 'Ada@Example.test', displayName: 'Ada Lovelace', password: TEST_PASSWORD });
    expect(res.status).toBe(201);
    const me = res.body as MeDto;
    expect(me).toMatchObject({
      email: 'ada@example.test',
      displayName: 'Ada Lovelace',
      role: 'OWNER',
      workspace: { id: expect.any(String), name: "Ada Lovelace's workspace" },
    });
    expect(JSON.stringify(res.body)).not.toContain(TEST_PASSWORD);
    expect(([] as string[]).concat(res.headers['set-cookie'] ?? []).some((c) => c.startsWith('forgeops_session='))).toBe(true);

    // The session works and reports the same workspace.
    const again = await agent.get('/api/v1/auth/me').expect(200);
    expect((again.body as MeDto).workspace).toEqual(me.workspace);

    const { rows } = await ctx.pool.query(`select u.role, u.workspace_id, w.name from users u join workspaces w on w.id = u.workspace_id`);
    expect(rows).toEqual([{ role: 'OWNER', workspace_id: me.workspace.id, name: "Ada Lovelace's workspace" }]);
    const audit = (await ctx.pool.query(`select action, workspace_id from audit_events order by occurred_at, action`)).rows;
    expect(audit).toEqual(
      expect.arrayContaining([
        { action: 'member.created', workspace_id: me.workspace.id },
        { action: 'workspace.created', workspace_id: me.workspace.id },
        { action: 'auth.login', workspace_id: me.workspace.id },
      ]),
    );

    // The new user can sign in again later with the same password.
    const session = await login(ctx.app, 'ada@example.test');
    expect(session.me.workspace.id).toBe(me.workspace.id);
  });

  it('uses the workspace name the user chose', async () => {
    const { res } = await signup({ email: 'team@example.test', displayName: 'Team Lead', password: TEST_PASSWORD, workspaceName: '  Platform team ' });
    expect(res.status).toBe(201);
    expect((res.body as MeDto).workspace.name).toBe('Platform team');
  });

  it('gives every sign-up its own workspace', async () => {
    const a = (await signup({ email: 'a@example.test', displayName: 'A', password: TEST_PASSWORD })).res.body as MeDto;
    const b = (await signup({ email: 'b@example.test', displayName: 'B', password: TEST_PASSWORD })).res.body as MeDto;
    expect(a.workspace.id).not.toBe(b.workspace.id);
    expect(await count('workspaces')).toBe(2);
  });

  it('rejects a taken email with 409 and creates no user, workspace or session', async () => {
    await createUser(ctx.pool, { email: 'taken@example.test', role: 'OPERATOR' });
    const before = { users: await count('users'), workspaces: await count('workspaces'), sessions: await count('sessions') };

    for (const email of ['taken@example.test', ' TAKEN@example.test ']) {
      const { res } = await signup({ email, displayName: 'Someone', password: TEST_PASSWORD });
      expect(res.status, email).toBe(409);
      expect(res.body.code).toBe('EMAIL_TAKEN');
      expect(([] as string[]).concat(res.headers['set-cookie'] ?? []).some((c) => c.startsWith('forgeops_session='))).toBe(false);
    }
    expect({ users: await count('users'), workspaces: await count('workspaces'), sessions: await count('sessions') }).toEqual(before);
    const denied = (await ctx.pool.query(`select outcome, workspace_id from audit_events where action = 'auth.signup'`)).rows;
    expect(denied).toEqual([
      { outcome: 'denied', workspace_id: null },
      { outcome: 'denied', workspace_id: null },
    ]);
  });

  it('is idempotent under a double submit: concurrent sign-ups for one email create exactly one account and workspace', async () => {
    const body = { email: 'race@example.test', displayName: 'Racer', password: TEST_PASSWORD };
    const results = await Promise.all([signup(body), signup(body), signup(body)]);
    const statuses = results.map((r) => r.res.status).sort();
    expect(statuses).toEqual([201, 409, 409]);
    expect(await count('users')).toBe(1);
    expect(await count('workspaces')).toBe(1);
  });

  it('validates the request and writes nothing on invalid input', async () => {
    const valid = { email: 'v@example.test', displayName: 'Valid', password: TEST_PASSWORD };
    for (const body of [
      {},
      { ...valid, email: 'not-an-email' },
      { ...valid, password: 'short' },
      { ...valid, displayName: '   ' },
      { ...valid, workspaceName: '   ' },
      { ...valid, workspaceName: 'x'.repeat(101) },
      { ...valid, role: 'OWNER' },
    ]) {
      const { res } = await signup(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.code).toBe('VALIDATION_FAILED');
    }
    expect(await count('users')).toBe(0);
    expect(await count('workspaces')).toBe(0);
  });

  it('requires the CSRF token like every other state-changing request', async () => {
    const res = await request(ctx.app.getHttpServer())
      .post('/api/v1/auth/signup')
      .send({ email: 'nocsrf@example.test', displayName: 'No CSRF', password: TEST_PASSWORD });
    expect(res.status).toBe(403);
    expect(await count('users')).toBe(0);
  });

  it('is rate limited with the login limits, per email and per IP', async () => {
    // LOGIN_RATE_LIMIT_PER_MINUTE=2: the same IP and email twice a minute, and one IP 8 times a minute (×4).
    const limited = await startTestApp({ LOGIN_RATE_LIMIT_PER_MINUTE: '2' });
    const attempt = async (email: string) => {
      const { agent, csrf } = await anonymous(limited.app);
      return (await agent.post('/api/v1/auth/signup').set(CSRF_HEADER, csrf).send({ email, displayName: 'RL', password: TEST_PASSWORD })).status;
    };
    try {
      expect([await attempt('same@example.test'), await attempt('same@example.test'), await attempt('same@example.test')]).toEqual([201, 409, 429]);
      const spread: number[] = [];
      for (let i = 0; i < 7; i++) spread.push(await attempt(`rl${i}@example.test`));
      // The refused request did not count against the IP: 2 + 6 requests reach the per-IP limit of 8.
      expect(spread).toEqual([201, 201, 201, 201, 201, 201, 429]);
      expect(await count('users')).toBe(7);
    } finally {
      await limited.close();
    }
  });
});
