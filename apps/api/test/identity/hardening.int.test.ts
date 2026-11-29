import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSRF_HEADER } from '@forgeops/contracts';
import { loadConfig } from '../../src/common/config/config';
import { anonymous, createUser, resetDatabase, startTestApp, type TestContext } from '../support/test-app';

describe('security hardening (security review M1, M2, L2, L3)', () => {
  let ctx: TestContext;
  beforeAll(async () => {
    ctx = await startTestApp({ LOGIN_RATE_LIMIT_PER_MINUTE: '3' });
    await resetDatabase(ctx.pool);
    await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER' });
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('ignores a spoofed X-Forwarded-For when keying the login rate limit (M1)', async () => {
    const { agent, csrf } = await anonymous(ctx.app);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await agent
        .post('/api/v1/auth/login')
        .set(CSRF_HEADER, csrf)
        .set('X-Forwarded-For', `203.0.113.${i}`)
        .send({ email: 'owner@example.test', password: 'wrong-wrong-wrong' });
      statuses.push(res.status);
    }
    expect(statuses.slice(3)).toEqual([429, 429]);
  });

  it('limits password spraying from one IP across many emails (M2)', async () => {
    const { agent, csrf } = await anonymous(ctx.app);
    const statuses: number[] = [];
    // login-ip allows 4 × 3 = 12 per minute; earlier test in this file already used 5.
    for (let i = 0; i < 10; i++) {
      const res = await agent.post('/api/v1/auth/login').set(CSRF_HEADER, csrf).send({ email: `user${i}@example.test`, password: 'wrong-wrong-wrong' });
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
  });

  it('sends security headers on API responses (L3)', async () => {
    const res = await request(ctx.app.getHttpServer()).get('/api/v1/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('refuses insecure cookies in production configuration (L2)', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://x' })).toThrow(/COOKIE_SECURE/);
    expect(loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://x', COOKIE_SECURE: 'true' }).COOKIE_SECURE).toBe(true);
  });
});
