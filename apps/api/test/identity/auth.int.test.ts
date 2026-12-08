import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER } from '@forgeops/contracts';
import { anonymous, createUser, login, resetDatabase, startTestApp, TEST_PASSWORD, type TestContext } from '../support/test-app';

describe('Feature 01 — authentication', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await startTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.pool);
    await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER', displayName: 'Olivia Owner' });
  });

  it('logs in, sets a hardened session cookie and never returns the token', async () => {
    const { agent, csrf } = await anonymous(ctx.app);
    const res = await agent.post('/api/v1/auth/login').set(CSRF_HEADER, csrf).send({ email: 'OWNER@example.test', password: TEST_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ email: 'owner@example.test', role: 'OWNER', displayName: 'Olivia Owner' });
    expect(res.body.permissions).toContain('execution:approve');
    expect(JSON.stringify(res.body)).not.toMatch(/token|passwordHash/i);
    const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('forgeops_session='));
    expect(cookie).toBeDefined();
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    const { rows } = await ctx.pool.query('select token_hash from sessions');
    expect(rows).toHaveLength(1);
    expect(cookie).not.toContain(rows[0].token_hash);
  });

  it('returns the same generic error for a wrong password and an unknown user, and audits both', async () => {
    const { agent, csrf } = await anonymous(ctx.app);
    const wrong = await agent.post('/api/v1/auth/login').set(CSRF_HEADER, csrf).send({ email: 'owner@example.test', password: 'nope-nope-nope' });
    const unknown = await agent.post('/api/v1/auth/login').set(CSRF_HEADER, csrf).send({ email: 'ghost@example.test', password: 'nope-nope-nope' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
    expect(unknown.body.message).toBe(wrong.body.message);
    const { rows } = await ctx.pool.query(`select outcome, severity, metadata from audit_events where action = 'auth.login'`);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.outcome === 'denied' && r.severity === 'security')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('nope-nope-nope');
  });

  it('rejects login for a deactivated user with the same generic error, creates no session and audits the reason', async () => {
    await createUser(ctx.pool, { email: 'gone@example.test', role: 'OPERATOR', active: false });
    const { agent, csrf } = await anonymous(ctx.app);
    const res = await agent.post('/api/v1/auth/login').set(CSRF_HEADER, csrf).send({ email: 'gone@example.test', password: TEST_PASSWORD });
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
    expect(JSON.stringify(res.body)).not.toMatch(/inactive|deactivated/i);
    expect(([] as string[]).concat(res.headers['set-cookie'] ?? []).some((c) => c.startsWith('forgeops_session='))).toBe(false);
    const { rows: sessions } = await ctx.pool.query('select 1 from sessions');
    expect(sessions).toHaveLength(0);
    const { rows } = await ctx.pool.query(`select metadata from audit_events where action = 'auth.login'`);
    expect(rows[0].metadata).toMatchObject({ reason: 'inactive' });
  });

  it('normalises the email (trim and case) and rejects malformed input with 400 before any lookup', async () => {
    const { agent, csrf } = await anonymous(ctx.app);
    const ok = await agent.post('/api/v1/auth/login').set(CSRF_HEADER, csrf).send({ email: '  Owner@Example.TEST  ', password: TEST_PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.body.email).toBe('owner@example.test');

    for (const body of [
      { email: 'not-an-email', password: TEST_PASSWORD },
      { email: 'owner@example.test', password: '' },
      { email: 'owner@example.test', password: 'x'.repeat(257) },
      { email: 'owner@example.test', password: TEST_PASSWORD, role: 'OWNER' },
    ]) {
      const res = await agent.post('/api/v1/auth/login').set(CSRF_HEADER, csrf).send(body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(res.body)).not.toContain(TEST_PASSWORD);
    }
  });

  it('requires a matching CSRF token for state-changing requests', async () => {
    const agent = request.agent(ctx.app.getHttpServer());
    const noToken = await agent.post('/api/v1/auth/login').send({ email: 'owner@example.test', password: TEST_PASSWORD });
    expect(noToken.status).toBe(403);
    expect(noToken.body.code).toBe('CSRF_INVALID');
    await agent.get('/api/v1/auth/csrf');
    const mismatch = await agent
      .post('/api/v1/auth/login')
      .set(CSRF_HEADER, 'x'.repeat(43))
      .send({ email: 'owner@example.test', password: TEST_PASSWORD });
    expect(mismatch.status).toBe(403);
  });

  it('rejects unauthenticated access to protected routes', async () => {
    const res = await request(ctx.app.getHttpServer()).get('/api/v1/auth/me');
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ statusCode: 401, code: 'UNAUTHENTICATED' });
    expect(typeof res.body.requestId).toBe('string');
  });

  it('logout requires the CSRF header and a session', async () => {
    const s = await login(ctx.app, 'owner@example.test');
    const noCsrf = await s.agent.post('/api/v1/auth/logout');
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.code).toBe('CSRF_INVALID');
    await s.agent.get('/api/v1/auth/me').expect(200);

    const { agent, csrf } = await anonymous(ctx.app);
    await agent.post('/api/v1/auth/logout').set(CSRF_HEADER, csrf).expect(401);
  });

  it('logout revokes the session server-side', async () => {
    const s = await login(ctx.app, 'owner@example.test');
    await s.agent.get('/api/v1/auth/me').expect(200);
    const out = await s.agent.post('/api/v1/auth/logout').set(CSRF_HEADER, s.csrf).expect(204);
    // The cookie is cleared with the attributes it was set with.
    const cleared = ([] as string[]).concat(out.headers['set-cookie'] ?? []).find((c) => c.startsWith('forgeops_session='));
    expect(cleared).toMatch(/^forgeops_session=;/);
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
    expect(cleared).toMatch(/HttpOnly/);
    expect(cleared).toMatch(/SameSite=Strict/);
    expect(cleared).toMatch(/Path=\//);
    await s.agent.get('/api/v1/auth/me').expect(401);
    const { rows } = await ctx.pool.query('select revoked_reason from sessions');
    expect(rows[0].revoked_reason).toBe('logout');
  });

  it('enforces idle expiry (30 min) and absolute expiry (12 h) server-side', async () => {
    const idle = await login(ctx.app, 'owner@example.test');
    await ctx.pool.query(`update sessions set last_seen_at = now() - interval '31 minutes'`);
    await idle.agent.get('/api/v1/auth/me').expect(401);

    const absolute = await login(ctx.app, 'owner@example.test');
    await ctx.pool.query(`update sessions set expires_at = now() - interval '1 second' where revoked_at is null`);
    await absolute.agent.get('/api/v1/auth/me').expect(401);
    const { rows } = await ctx.pool.query('select revoked_reason from sessions order by created_at');
    expect(rows.map((r) => r.revoked_reason)).toEqual(['idle_expiry', 'absolute_expiry']);
  });

  it('treats a revoked or forged session token as unauthenticated', async () => {
    const s = await login(ctx.app, 'owner@example.test');
    await ctx.pool.query(`update sessions set revoked_at = now(), revoked_reason = 'test'`);
    await s.agent.get('/api/v1/auth/me').expect(401);
    await request(ctx.app.getHttpServer()).get('/api/v1/auth/me').set('Cookie', 'forgeops_session=forged-token-value').expect(401);
  });

  it('password change verifies the current password and revokes other sessions', async () => {
    const a = await login(ctx.app, 'owner@example.test');
    const b = await login(ctx.app, 'owner@example.test');

    const bad = await a.agent.post('/api/v1/auth/password').set(CSRF_HEADER, a.csrf).send({ currentPassword: 'wrong-password-x', newPassword: 'a-brand-new-password' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVALID_CURRENT_PASSWORD');

    const weak = await a.agent.post('/api/v1/auth/password').set(CSRF_HEADER, a.csrf).send({ currentPassword: TEST_PASSWORD, newPassword: 'short' });
    expect(weak.status).toBe(400);
    expect(weak.body.code).toBe('VALIDATION_FAILED');

    await a.agent.post('/api/v1/auth/password').set(CSRF_HEADER, a.csrf).send({ currentPassword: TEST_PASSWORD, newPassword: 'a-brand-new-password' }).expect(204);
    await a.agent.get('/api/v1/auth/me').expect(200);
    await b.agent.get('/api/v1/auth/me').expect(401);
    await login(ctx.app, 'owner@example.test', 'a-brand-new-password');
  });

  it('updates the display name and validates input', async () => {
    const s = await login(ctx.app, 'owner@example.test');
    const ok = await s.agent.patch('/api/v1/auth/me').set(CSRF_HEADER, s.csrf).send({ displayName: '  Olivia  ' });
    expect(ok.status).toBe(200);
    expect(ok.body.displayName).toBe('Olivia');
    await s.agent.patch('/api/v1/auth/me').set(CSRF_HEADER, s.csrf).send({ displayName: '' }).expect(400);
    await s.agent.patch('/api/v1/auth/me').set(CSRF_HEADER, s.csrf).send({ displayName: 'x', role: 'OWNER' }).expect(400);
  });

  it('returns a consistent error for malformed JSON', async () => {
    const { agent, csrf } = await anonymous(ctx.app);
    const res = await agent.post('/api/v1/auth/login').set(CSRF_HEADER, csrf).set('Content-Type', 'application/json').send('{"email":');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('MALFORMED_JSON');
  });
});

describe('Feature 01 — login rate limiting', () => {
  let ctx: TestContext;
  beforeAll(async () => {
    ctx = await startTestApp({ LOGIN_RATE_LIMIT_PER_MINUTE: '3' });
    await resetDatabase(ctx.pool);
    await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER' });
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('blocks repeated failed attempts for the same IP and email', async () => {
    const { agent, csrf } = await anonymous(ctx.app);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await agent.post('/api/v1/auth/login').set(CSRF_HEADER, csrf).send({ email: 'owner@example.test', password: 'wrong-wrong-wrong' });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
    expect(statuses.slice(3)).toEqual([429, 429]);
  });

  it('answers a blocked attempt with 429 RATE_LIMITED and a Retry-After hint, even with the correct password, and creates no session', async () => {
    const { agent, csrf } = await anonymous(ctx.app);
    const res = await agent.post('/api/v1/auth/login').set(CSRF_HEADER, csrf).send({ email: 'owner@example.test', password: TEST_PASSWORD });
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('RATE_LIMITED');
    // @nestjs/throttler names the header after the bucket that blocked (Retry-After-login).
    const retryAfter = Object.entries(res.headers).find(([name]) => name.startsWith('retry-after'));
    expect(Number(retryAfter?.[1])).toBeGreaterThan(0);
    const { rows } = await ctx.pool.query('select 1 from sessions');
    expect(rows).toHaveLength(0);
  });
});
