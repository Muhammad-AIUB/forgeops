import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, type NotificationDto, type Page } from '@forgeops/contracts';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { anonymous, createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';

const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

describe('Feature 12 — notifications API', () => {
  let ctx: TestContext;
  let aliceId: string;
  let bobId: string;
  let alice: Session;
  let bob: Session;

  beforeAll(async () => {
    ctx = await startTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.pool);
    aliceId = (await createUser(ctx.pool, { email: 'alice@example.test', role: 'OPERATOR' })).id;
    bobId = (await createUser(ctx.pool, { email: 'bob@example.test', role: 'OWNER' })).id;
    alice = await login(ctx.app, 'alice@example.test');
    bob = await login(ctx.app, 'bob@example.test');
  });

  async function seed(recipientId: string, n: number, prefix = 'n'): Promise<void> {
    for (let i = 1; i <= n; i++) {
      await ctx.pool.query(
        `insert into notifications (recipient_id, kind, title, body, link, dedupe_key, created_at) values ($1, 'execution.completed', $2, 'body', '/executions/x', $3, $4)`,
        [recipientId, `${prefix}${i}`, `${prefix}:${i}`, new Date(Date.UTC(2026, 0, i)).toISOString()],
      );
    }
  }
  const list = async (s: Session, qs = '') => (await s.agent.get(`/api/v1/notifications${qs}`).expect(200)).body as Page<NotificationDto>;
  const unread = async (s: Session) => ((await s.agent.get('/api/v1/notifications/unread-count').expect(200)).body as { count: number }).count;

  it('requires authentication (401) and CSRF on POST (403)', async () => {
    const server = request(ctx.app.getHttpServer());
    expect((await server.get('/api/v1/notifications')).status).toBe(401);
    expect((await server.get('/api/v1/notifications/unread-count')).status).toBe(401);
    const anon = await anonymous(ctx.app);
    expect((await anon.agent.post('/api/v1/notifications/read-all').set(CSRF_HEADER, anon.csrf)).status).toBe(401);
    const noCsrf = await alice.agent.post('/api/v1/notifications/read-all');
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.code).toBe('CSRF_INVALID');
  });

  it('is available to Operators as well as Owners', async () => {
    await seed(aliceId, 1);
    expect((await list(alice)).total).toBe(1);
    expect((await list(bob)).total).toBe(0);
  });

  it('lists only own notifications, newest first, paginated', async () => {
    await seed(aliceId, 5, 'a');
    await seed(bobId, 2, 'b');
    const page1 = await list(alice, '?page=1&pageSize=2');
    expect(page1).toMatchObject({ total: 5, page: 1, pageSize: 2 });
    expect(page1.items.map((n) => n.title)).toEqual(['a5', 'a4']);
    const page3 = await list(alice, '?page=3&pageSize=2');
    expect(page3.items.map((n) => n.title)).toEqual(['a1']);
    expect((await list(bob)).items.map((n) => n.title)).toEqual(['b2', 'b1']);
    expect(page1.items[0]).toEqual({
      id: expect.any(String),
      kind: 'execution.completed',
      title: 'a5',
      body: 'body',
      link: '/executions/x',
      createdAt: '2026-01-05T00:00:00.000Z',
      readAt: null,
    });
  });

  it('filters by unread and counts unread', async () => {
    await seed(aliceId, 3);
    const first = (await list(alice)).items[0]!;
    await alice.agent.post(`/api/v1/notifications/${first.id}/read`).set(CSRF_HEADER, alice.csrf).expect(200);
    expect((await list(alice, '?unread=true')).total).toBe(2);
    expect((await list(alice, '?unread=false')).items.map((n) => n.id)).toEqual([first.id]);
    expect(await unread(alice)).toBe(2);
    expect(await unread(bob)).toBe(0);
  });

  it('rejects invalid query values with 400', async () => {
    for (const qs of ['unread=maybe', 'page=0', 'pageSize=1000']) {
      const res = await alice.agent.get(`/api/v1/notifications?${qs}`);
      expect(res.status, qs).toBe(400);
    }
  });

  it('marks one as read idempotently, keeping the first readAt', async () => {
    await seed(aliceId, 1);
    const n = (await list(alice)).items[0]!;
    const r1 = await alice.agent.post(`/api/v1/notifications/${n.id}/read`).set(CSRF_HEADER, alice.csrf);
    expect(r1.status).toBe(200);
    expect(r1.body.readAt).toEqual(expect.any(String));
    const r2 = await alice.agent.post(`/api/v1/notifications/${n.id}/read`).set(CSRF_HEADER, alice.csrf);
    expect(r2.status).toBe(200);
    expect(r2.body.readAt).toBe(r1.body.readAt);
    expect(await unread(alice)).toBe(0);
  });

  it("returns 404 for another user's notification and leaves it unread", async () => {
    await seed(bobId, 1);
    const bobs = (await list(bob)).items[0]!;
    const res = await alice.agent.post(`/api/v1/notifications/${bobs.id}/read`).set(CSRF_HEADER, alice.csrf);
    expect(res.status).toBe(404);
    expect(await unread(bob)).toBe(1);
  });

  it('returns 404 for malformed and unknown ids', async () => {
    for (const id of ['not-a-uuid', UNKNOWN_ID]) {
      const res = await alice.agent.post(`/api/v1/notifications/${id}/read`).set(CSRF_HEADER, alice.csrf);
      expect(res.status, id).toBe(404);
    }
  });

  it('read-all marks only own unread notifications and reports the count', async () => {
    await seed(aliceId, 3);
    await seed(bobId, 2);
    const first = (await list(alice)).items[0]!;
    await alice.agent.post(`/api/v1/notifications/${first.id}/read`).set(CSRF_HEADER, alice.csrf).expect(200);
    const res = await alice.agent.post('/api/v1/notifications/read-all').set(CSRF_HEADER, alice.csrf);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: 2 });
    expect(await unread(alice)).toBe(0);
    expect(await unread(bob)).toBe(2);
    const again = await alice.agent.post('/api/v1/notifications/read-all').set(CSRF_HEADER, alice.csrf);
    expect(again.body).toEqual({ updated: 0 });
  });

  it('shows notifications produced by the publish interface, deduplicated', async () => {
    const svc = ctx.app.get(NotificationsService);
    const input = { recipientIds: [aliceId, aliceId, bobId], kind: 'approval.requested' as const, title: 'Approve', body: 'Please', link: '/approvals/1', dedupeKey: 'approval.requested:1' };
    await svc.publish(input);
    await svc.publish(input);
    expect((await list(alice)).items.map((n) => n.kind)).toEqual(['approval.requested']);
    expect(await unread(bob)).toBe(1);
  });
});
