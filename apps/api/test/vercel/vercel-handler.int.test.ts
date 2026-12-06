import { createServer, type Server } from 'node:http';
import { NestFactory } from '@nestjs/core';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { CSRF_COOKIE, CSRF_HEADER } from '@forgeops/contracts';
import { createVercelHandler, type VercelHandler, type VercelRuntime } from '../../src/vercel';
import { TEST_PASSWORD, createUser, resetDatabase } from '../support/test-app';

/**
 * The function entry point, exercised as Vercel would: one `(req, res)` handler per instance, no `listen()` in
 * our code, the PostgreSQL container as the database. These tests show that the HTTP pipeline (cookies, CSRF,
 * security headers, error envelope) is unchanged behind the entry point. They do NOT show anything about the
 * Vercel platform itself (routing, tracing, runtime helpers); that needs a real Vercel deployment.
 */

function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: inject('databaseUrl'),
    TEMPORAL_ENABLED: 'false',
    COOKIE_SECURE: 'true',
    LOGIN_RATE_LIMIT_PER_MINUTE: '1000',
    ...overrides,
  };
}

function fakeRuntime() {
  const waited: Array<Promise<unknown>> = [];
  const attached: Pool[] = [];
  const runtime: VercelRuntime = {
    waitUntil: (p) => {
      waited.push(p);
    },
    attachDatabasePool: (pool) => {
      attached.push(pool);
    },
  };
  return { runtime, waited, attached };
}

function serve(handler: VercelHandler): Server {
  return createServer((req, res) => handler(req, res));
}

describe('Vercel Function entry point', () => {
  let admin: Pool;

  beforeAll(async () => {
    admin = new Pool({ connectionString: inject('databaseUrl'), max: 2 });
    await resetDatabase(admin);
    await createUser(admin, { email: 'owner@example.test', role: 'OWNER' });
  });

  afterAll(async () => {
    await admin.end();
  });

  it('initialises once per instance, hands the pool to Vercel, and serves health and readiness', async () => {
    const { runtime, attached } = fakeRuntime();
    const create = vi.spyOn(NestFactory, 'create');
    const handler = createVercelHandler(runtime, env());
    const server = serve(handler);
    try {
      expect(create).not.toHaveBeenCalled(); // nothing runs at import or construction time
      const responses = await Promise.all(Array.from({ length: 6 }, () => request(server).get('/api/v1/health')));
      expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
      expect(responses[0]?.body).toEqual({ status: 'ok' });
      expect(create).toHaveBeenCalledTimes(1); // concurrent cold-start requests share one initialisation
      expect(attached).toHaveLength(1);

      // Readiness needs Temporal too; with it disabled the API correctly says it is not ready (and still answers).
      const ready = await request(server).get('/api/v1/ready');
      expect(ready.status).toBe(503);
      expect(ready.body).toEqual({ status: 'not_ready' });
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      create.mockRestore();
      await handler.close();
    }
  });

  it('keeps the API security headers and error envelope', async () => {
    const handler = createVercelHandler(fakeRuntime().runtime, env());
    const server = serve(handler);
    try {
      const res = await request(server).get('/api/v1/does-not-exist');
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(res.headers['x-powered-by']).toBeUndefined();
    } finally {
      await handler.close();
    }
  });

  it('answers 503 in the API error envelope when initialisation fails, and recovers on the next request', async () => {
    const broken = env();
    delete broken.DATABASE_URL;
    const handler = createVercelHandler(fakeRuntime().runtime, broken);
    const server = serve(handler);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const res = await request(server).get('/api/v1/health');
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ statusCode: 503, code: 'API_UNAVAILABLE', message: 'The API is not available.' });
        expect(res.headers['cache-control']).toBe('no-store');
      }
      // Field names only: no value is ever echoed.
      expect(errors.mock.calls.flat().join(' ')).toContain('DATABASE_URL');

      broken.DATABASE_URL = inject('databaseUrl');
      const recovered = await request(server).get('/api/v1/health');
      expect(recovered.status).toBe(200);
    } finally {
      errors.mockRestore();
      await handler.close();
    }
  });

  it('refuses to start in production without Secure cookies', async () => {
    const handler = createVercelHandler(fakeRuntime().runtime, env({ NODE_ENV: 'production', COOKIE_SECURE: 'false' }));
    const server = serve(handler);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const res = await request(server).get('/api/v1/health');
      expect(res.status).toBe(503);
      expect(errors.mock.calls.flat().join(' ')).toContain('COOKIE_SECURE');
    } finally {
      errors.mockRestore();
      await handler.close();
    }
  });

  it('keeps cookie flags and CSRF behaviour unchanged behind the function', async () => {
    const handler = createVercelHandler(fakeRuntime().runtime, env());
    const server = serve(handler);
    // The cookies are Secure (as in production) and this test talks plain HTTP, so a cookie jar would drop them.
    // Cookies are therefore carried by hand, which also makes every attribute visible.
    const cookies = new Map<string, string>();
    const remember = (res: request.Response): string[] => {
      const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
      for (const c of setCookie) {
        const [pair = ''] = c.split(';');
        const [name = '', ...value] = pair.split('=');
        cookies.set(name, value.join('='));
      }
      return setCookie;
    };
    const jar = (): string => [...cookies].map(([n, v]) => `${n}=${v}`).join('; ');
    const credentials = { email: 'owner@example.test', password: TEST_PASSWORD };
    try {
      const csrfRes = await request(server).get('/api/v1/auth/csrf').expect(200);
      const csrf = (csrfRes.body as { csrfToken: string }).csrfToken;
      const csrfCookie = remember(csrfRes).find((c) => c.startsWith(`${CSRF_COOKIE}=`));
      expect(csrfCookie).toMatch(/Secure/);
      expect(csrfCookie).toMatch(/SameSite=Strict/);
      expect(csrfCookie).not.toMatch(/HttpOnly/); // the SPA must read it (double submit)

      // No CSRF header: refused with the CSRF error, and no session is created.
      const refused = await request(server).post('/api/v1/auth/login').set('Cookie', jar()).send(credentials);
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: 'CSRF_INVALID' });
      expect(remember(refused).some((c) => c.startsWith('forgeops_session='))).toBe(false);

      // Wrong CSRF header: refused.
      const wrong = await request(server).post('/api/v1/auth/login').set('Cookie', jar()).set(CSRF_HEADER, 'not-the-token-not-the-token').send(credentials);
      expect(wrong.status).toBe(403);
      expect(wrong.body).toMatchObject({ code: 'CSRF_INVALID' });

      // Right CSRF, wrong password: the generic 401, still no session.
      const bad = await request(server).post('/api/v1/auth/login').set('Cookie', jar()).set(CSRF_HEADER, csrf).send({ ...credentials, password: 'wrong-password-123' });
      expect(bad.status).toBe(401);
      expect(remember(bad).some((c) => c.startsWith('forgeops_session='))).toBe(false);

      const ok = await request(server).post('/api/v1/auth/login').set('Cookie', jar()).set(CSRF_HEADER, csrf).send(credentials);
      expect(ok.status).toBe(200);
      const session = remember(ok).find((c) => c.startsWith('forgeops_session='));
      expect(session).toMatch(/HttpOnly/);
      expect(session).toMatch(/Secure/);
      expect(session).toMatch(/SameSite=Strict/);
      expect(session).toMatch(/Path=\//);

      // The session survives across requests served by the same instance; state-changing calls still need CSRF.
      await request(server).get('/api/v1/auth/me').set('Cookie', jar()).expect(200);
      await request(server).post('/api/v1/auth/logout').set('Cookie', jar()).expect(403);
      await request(server).post('/api/v1/auth/logout').set('Cookie', jar()).set(CSRF_HEADER, csrf).expect(204);
      await request(server).get('/api/v1/auth/me').set('Cookie', jar()).expect(401);
    } finally {
      await handler.close();
    }
  });

  it('keeps the function alive until the response is sent, with a bounded wait', async () => {
    const { runtime, waited } = fakeRuntime();
    const handler = createVercelHandler(runtime, env());
    const server = serve(handler);
    try {
      await request(server).get('/api/v1/health').expect(200);
      expect(waited).toHaveLength(1);
      await expect(waited[0]).resolves.toBeUndefined(); // nothing in flight: settles at once, never rejects
    } finally {
      await handler.close();
    }
  });
});
