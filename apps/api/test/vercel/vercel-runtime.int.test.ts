import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { CSRF_COOKIE } from '@forgeops/contracts';
import { createVercelHandler, type VercelHandler } from '../../src/vercel';
import { createUser, resetDatabase } from '../support/test-app';
import { fakeRuntime, functionEnv, serve, signInThrough, withCookies } from './support';

/**
 * Serverless runtime behaviour of the function entry point: database connections under reuse and concurrency,
 * the real `attachDatabasePool` / `waitUntil` from `@vercel/functions` (driven through the request context Vercel
 * provides), and the browser-facing guarantees (session persistence across cold starts, logout, same origin).
 * None of this proves anything about the Vercel platform itself; it proves the code is correct against the
 * documented contract of those helpers.
 */

const handlers: VercelHandler[] = [];

function instance(overrides: Record<string, string> = {}) {
  const fake = fakeRuntime();
  const handler = createVercelHandler(fake.runtime, functionEnv(overrides));
  handlers.push(handler);
  return { ...fake, handler, server: serve(handler) };
}

describe('Vercel Function runtime behaviour', () => {
  let admin: Pool;

  /** Server-side connections opened by function instances (the API names them `forgeops-api`). */
  async function apiConnections(): Promise<number> {
    const { rows } = await admin.query(`select count(*)::int as n from pg_stat_activity where application_name = 'forgeops-api' and datname = current_database()`);
    return rows[0].n as number;
  }

  async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 5_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (done(value) || Date.now() > deadline) return value;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: inject('databaseUrl'), max: 2, application_name: 'forgeops-test-admin' });
    await resetDatabase(admin);
    await createUser(admin, { email: 'owner@example.test', role: 'OWNER' });
  });

  afterEach(async () => {
    for (const handler of handlers.splice(0)) await handler.close();
  });

  afterAll(async () => {
    await admin.end();
  });

  describe('PostgreSQL connections under serverless reuse and concurrency', () => {
    it('one bounded pool per instance, handed to attachDatabasePool and reused across requests', async () => {
      const { server, attached, handler } = instance({ DATABASE_POOL_MAX: '3' });
      const session = await signInThrough(server, 'owner@example.test');
      for (let i = 0; i < 10; i += 1) await session.get('/auth/me').expect(200);

      expect(attached).toHaveLength(1); // attached once per instance, not once per request
      const pool = attached[0] as Pool;
      expect(pool.options.max).toBe(3);
      expect(pool.totalCount).toBeGreaterThan(0); // it is the pool that serves the queries
      expect(pool.totalCount).toBeLessThanOrEqual(3);
      const open = await apiConnections();
      expect(open).toBeGreaterThan(0); // idle connections are kept for the next request (reuse)...
      expect(open).toBeLessThanOrEqual(3); // ...never more than the configured maximum

      await handler.close();
      expect(await eventually(apiConnections, (n) => n === 0)).toBe(0); // shutdown releases every connection
    });

    it('a burst of concurrent requests never opens more connections than DATABASE_POOL_MAX, and every request is served', async () => {
      const { server } = instance({ DATABASE_POOL_MAX: '3' });
      const session = await signInThrough(server, 'owner@example.test');

      let peak = 0;
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          peak = Math.max(peak, await apiConnections());
          await new Promise((r) => setTimeout(r, 5));
        }
      })();
      const results = await Promise.all(Array.from({ length: 60 }, () => session.get('/auth/me')));
      sampling = false;
      await sampler;

      expect(results.map((r) => r.status)).toEqual(Array.from({ length: 60 }, () => 200));
      expect(peak).toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(3);
    });

    it('N instances hold at most N x DATABASE_POOL_MAX connections in total (what the pooler limit must cover)', async () => {
      const instances = [instance({ DATABASE_POOL_MAX: '2' }), instance({ DATABASE_POOL_MAX: '2' }), instance({ DATABASE_POOL_MAX: '2' })];
      const sessions = await Promise.all(instances.map((i) => signInThrough(i.server, 'owner@example.test')));

      let peak = 0;
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          peak = Math.max(peak, await apiConnections());
          await new Promise((r) => setTimeout(r, 5));
        }
      })();
      const results = await Promise.all(sessions.flatMap((s) => Array.from({ length: 20 }, () => s.get('/auth/me'))));
      sampling = false;
      await sampler;

      expect(results.every((r) => r.status === 200)).toBe(true);
      expect(peak).toBeLessThanOrEqual(3 * 2);
    });

    it('the real attachDatabasePool accepts the pool and, on Vercel, holds the instance until idle connections are released', async () => {
      // Vercel provides a request context and sets these variables; outside Vercel the real helper is a no-op.
      const requestContext = Symbol.for('@vercel/request-context');
      const global = globalThis as unknown as Record<symbol, unknown>;
      const held: Array<Promise<unknown>> = [];
      const saved = { url: process.env.VERCEL_URL, region: process.env.VERCEL_REGION, context: global[requestContext] };
      process.env.VERCEL_URL = 'forgeops-test.vercel.app';
      process.env.VERCEL_REGION = 'test1';
      global[requestContext] = { get: () => ({ waitUntil: (p: Promise<unknown>) => held.push(p) }) };
      try {
        const handler = createVercelHandler(undefined /* the real @vercel/functions helpers */, functionEnv());
        handlers.push(handler);
        const server = serve(handler);
        const session = await signInThrough(server, 'owner@example.test');
        // An unsupported pool type would make attachDatabasePool throw during start-up, i.e. a 503 here.
        await session.get('/auth/me').expect(200);

        // The pool released a client and asked Vercel (via waitUntil) to keep the instance alive for the idle timeout.
        const idleHolds = held.length;
        expect(idleHolds).toBeGreaterThan(1); // the per-request hold of the entry point plus idle-release holds
        const connectionsWhileHeld = await apiConnections();
        expect(connectionsWhileHeld).toBeGreaterThan(0);

        // When the last hold resolves, pg's 10 s idle timer has released the idle connections: nothing leaks
        // into the frozen instance.
        await Promise.all(held);
        expect(await eventually(apiConnections, (n) => n === 0, 3_000)).toBe(0);
      } finally {
        if (saved.url === undefined) delete process.env.VERCEL_URL;
        else process.env.VERCEL_URL = saved.url;
        if (saved.region === undefined) delete process.env.VERCEL_REGION;
        else process.env.VERCEL_REGION = saved.region;
        global[requestContext] = saved.context;
      }
    }, 60_000);

    it('an idle connection dropped by the server does not crash the instance (pool error listener)', async () => {
      const { server, attached } = instance({ DATABASE_POOL_MAX: '2' });
      const session = await signInThrough(server, 'owner@example.test');
      await session.get('/auth/me').expect(200);
      expect(await apiConnections()).toBeGreaterThan(0);

      // A pooler restart / Neon scale-to-zero: the server terminates the idle backends.
      await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'forgeops-api' and datname = current_database()`);
      expect(attached[0]?.listenerCount('error')).toBeGreaterThan(0);
      // The instance keeps serving: the dead client is discarded and a new one is opened.
      const after = await eventually(
        async () => (await session.get('/auth/me')).status,
        (status) => status === 200,
      );
      expect(after).toBe(200);
    });
  });

  describe('session, cookies, CSRF and logout across function instances', () => {
    it('a session started on one instance is valid on a freshly started one (cold start) and logout ends it everywhere', async () => {
      const first = instance();
      const session = await signInThrough(first.server, 'owner@example.test');
      await session.get('/auth/me').expect(200);
      await first.handler.close(); // the instance is gone; only PostgreSQL remembers the session

      const second = instance();
      const onSecond = withCookies(second.server, session.cookie(), session.csrf);
      const me = await onSecond.get('/auth/me').expect(200);
      expect(me.body).toMatchObject({ email: 'owner@example.test' });

      const third = instance();
      const onThird = withCookies(third.server, session.cookie(), session.csrf);
      await onThird.get('/auth/me').expect(200); // concurrent instances share the session too

      // Logout needs CSRF and is served by one instance; the session is then dead on all of them.
      await request(second.server).post('/api/v1/auth/logout').set('Cookie', session.cookie()).expect(403);
      const logout = await onSecond.post('/auth/logout');
      expect(logout.status).toBe(204);
      const cleared = ([] as string[]).concat(logout.headers['set-cookie'] ?? []).find((c) => c.startsWith('forgeops_session='));
      expect(cleared).toMatch(/Path=\//);
      expect(cleared).toMatch(/(Max-Age=0|Expires=Thu, 01 Jan 1970)/);
      await onSecond.get('/auth/me').expect(401);
      await onThird.get('/auth/me').expect(401);
      // A fourth, cold instance agrees: the server-side session row is revoked, not just the cookie dropped.
      const fourth = instance();
      await withCookies(fourth.server, session.cookie(), session.csrf).get('/auth/me').expect(401);
    });

    it('cookies are first-party: Secure, no Domain attribute, SameSite=Strict, and the API sends no CORS permission', async () => {
      const { server } = instance();
      const csrf = await request(server).get('/api/v1/auth/csrf').set('Origin', 'https://evil.example').expect(200);
      const cookie = ([] as string[]).concat(csrf.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${CSRF_COOKIE}=`));
      expect(cookie).toMatch(/Secure/);
      expect(cookie).toMatch(/SameSite=Strict/);
      expect(cookie).not.toMatch(/Domain=/i); // host-only: never shared with a parent domain or sibling deployment

      const session = await signInThrough(server, 'owner@example.test');
      const withOrigin = await request(server).get('/api/v1/auth/me').set('Cookie', session.cookie()).set('Origin', 'https://evil.example');
      expect(withOrigin.headers['access-control-allow-origin']).toBeUndefined();
      expect(withOrigin.headers['access-control-allow-credentials']).toBeUndefined();
      expect(withOrigin.headers['cross-origin-resource-policy']).toBe('same-origin');

      const preflight = await request(server)
        .options('/api/v1/auth/logout')
        .set('Origin', 'https://evil.example')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'x-csrf-token');
      expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
      expect(preflight.headers['access-control-allow-methods']).toBeUndefined();

      // A cross-site POST with the victim's cookies but without the CSRF header (the attacker cannot read it) is refused.
      const forged = await request(server).post('/api/v1/auth/logout').set('Cookie', session.cookie()).set('Origin', 'https://evil.example');
      expect(forged.status).toBe(403);
      expect(forged.body).toMatchObject({ code: 'CSRF_INVALID' });
      await session.get('/auth/me').expect(200); // and the session is untouched
    });
  });
});
