import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, type CreateInvitationResponse } from '@forgeops/contracts';
import { anonymous, createUser, login, resetDatabase, startTestApp, type TestContext } from '../support/test-app';

const NEW_PASSWORD = 'invited-user-long-password';
const newToken = (): string => randomBytes(32).toString('base64url');

/**
 * ADR-026 §8: the public invitation endpoints share two in-memory buckets per API instance — 10 requests per client
 * IP per minute and 5 attempts per token (keyed by its SHA-256) per 15 minutes — counted across preview and accept.
 * Each test boots its own app so the in-memory counters start empty.
 */
describe('ADR-026 — public invitation rate limits', () => {
  let ctx: TestContext | undefined;
  afterEach(async () => {
    await ctx?.close();
    ctx = undefined;
  });

  /** Boots an app with the production default limits (the shared test config raises them). */
  const boot = async (): Promise<TestContext> => {
    ctx = await startTestApp({ INVITATION_RATE_LIMIT_PER_MINUTE: '10', INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES: '5', LOGIN_RATE_LIMIT_PER_MINUTE: '1000' });
    await resetDatabase(ctx.pool);
    await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER' });
    return ctx;
  };

  const createInvitation = async (c: TestContext, email: string): Promise<CreateInvitationResponse> => {
    const owner = await login(c.app, 'owner@example.test');
    const res = await owner.agent.post('/api/v1/members/invitations').set(CSRF_HEADER, owner.csrf).send({ email, role: 'OPERATOR' });
    expect(res.status).toBe(201);
    return res.body as CreateInvitationResponse;
  };

  it('allows 5 attempts per token across preview and accept, then returns 429 RATE_LIMITED', async () => {
    const c = await boot();
    const { token } = await createInvitation(c, 'invitee@example.test');
    const anon = await anonymous(c.app);
    const post = (path: 'preview' | 'accept', body: Record<string, unknown>) =>
      anon.agent.post(`/api/v1/auth/invitations/${path}`).set(CSRF_HEADER, anon.csrf).send(body);

    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await post('preview', { token })).status);
    // The 5th attempt is an accept with an invalid password: still counted against the same token.
    statuses.push((await post('accept', { token, displayName: 'Ivy', password: 'short' })).status);
    const limited = await post('accept', { token, displayName: 'Ivy', password: NEW_PASSWORD });
    expect(statuses).toEqual([200, 200, 200, 200, 400]);
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('RATE_LIMITED');
    expect(JSON.stringify({ body: limited.body, headers: limited.headers })).not.toContain(token);
    // The limited request did nothing.
    expect(Number((await c.pool.query(`select count(*)::int as n from users where email = 'invitee@example.test'`)).rows[0].n)).toBe(0);
    // Another token from the same client is still allowed (6 of 10 IP requests used).
    expect((await post('preview', { token: newToken() })).status).toBe(400);
  });

  it('allows 10 requests per client IP per minute across preview and accept, whatever the token', async () => {
    const c = await boot();
    const anon = await anonymous(c.app);
    const statuses: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      const path = i % 2 === 0 ? 'preview' : 'accept';
      const body = path === 'preview' ? { token: newToken() } : { token: newToken(), displayName: 'Ivy', password: NEW_PASSWORD };
      statuses.push((await anon.agent.post(`/api/v1/auth/invitations/${path}`).set(CSRF_HEADER, anon.csrf).send(body)).status);
    }
    expect(statuses).toEqual(Array(10).fill(400));
    const limited = await anon.agent.post('/api/v1/auth/invitations/preview').set(CSRF_HEADER, anon.csrf).send({ token: newToken() });
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('RATE_LIMITED');
    // Only the ten requests that reached the service were audited; the limited one was not.
    expect(Number((await c.pool.query(`select count(*)::int as n from audit_events where action = 'member.invitation_rejected'`)).rows[0].n)).toBe(5);
  });

  it('keeps the invitation buckets separate from the login buckets', async () => {
    const c = await boot();
    const anon = await anonymous(c.app);
    for (let i = 0; i < 10; i += 1) {
      await anon.agent.post('/api/v1/auth/invitations/preview').set(CSRF_HEADER, anon.csrf).send({ token: newToken() });
    }
    expect((await anon.agent.post('/api/v1/auth/invitations/preview').set(CSRF_HEADER, anon.csrf).send({ token: newToken() })).status).toBe(429);
    // Login from the same client still works: it does not count against, or get counted by, the invitation buckets.
    const owner = await login(c.app, 'owner@example.test');
    expect(owner.me.email).toBe('owner@example.test');
  });
});
