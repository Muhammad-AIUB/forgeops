import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { CSRF_COOKIE, CSRF_HEADER } from '@forgeops/contracts';
import { createVercelHandler, type VercelHandler } from '../../src/vercel';
import { API_PATH_PARAM } from '../../src/vercel-routing';
import { TEST_PASSWORD, createUser, resetDatabase } from '../support/test-app';
import { fakeRuntime, functionEnv, serve, signInThrough } from './support';

/**
 * Nested /api/* routing through the real handler and the real NestJS application.
 *
 * On Vercel, the root vercel.json rewrites every `/api/<rest>` request to the one function (`/api/index`) and
 * carries `<rest>` in the `__forgeops_api_path` query parameter. Vercel's documentation does not say whether the
 * function then sees the original URL or the rewritten one, so these tests send both forms, exactly as a function
 * instance would receive them, and check that NestJS routes the request, with its method, headers, cookies, body
 * and query, as if the original URL had been called. They do not prove what Vercel delivers; the preview checks
 * in docs/VERCEL_DEPLOYMENT.md §9 do that.
 */

const p = API_PATH_PARAM;
const handlers: VercelHandler[] = [];

function instance() {
  const handler = createVercelHandler(fakeRuntime().runtime, functionEnv());
  handlers.push(handler);
  return serve(handler);
}

describe('Vercel Function: nested /api/* routing', () => {
  let admin: Pool;

  beforeAll(async () => {
    admin = new Pool({ connectionString: inject('databaseUrl'), max: 2 });
    await resetDatabase(admin);
    await createUser(admin, { email: 'owner@example.test', role: 'OWNER' });
  });

  afterEach(async () => {
    for (const handler of handlers.splice(0)) await handler.close();
  });

  afterAll(async () => {
    await admin.end();
  });

  it('serves health, readiness and the CSRF token from the rewritten URL and from the original URL', async () => {
    const server = instance();
    for (const url of [`/api/index?${p}=v1/health`, `/api/v1/health?${p}=v1/health`, '/api/v1/health']) {
      const res = await request(server).get(url);
      expect(res.status, url).toBe(200);
      expect(res.body, url).toEqual({ status: 'ok' });
    }
    // Temporal is disabled in tests, so readiness is correctly 503 with its own body (not a routing 404).
    const ready = await request(server).get(`/api/index?${p}=v1/ready`);
    expect(ready.status).toBe(503);
    expect(ready.body).toEqual({ status: 'not_ready' });

    const csrf = await request(server).get(`/api/index?${p}=v1/auth/csrf`);
    expect(csrf.status).toBe(200);
    expect(typeof (csrf.body as { csrfToken: unknown }).csrfToken).toBe('string');
    expect(([] as string[]).concat(csrf.headers['set-cookie'] ?? []).some((c) => c.startsWith(`${CSRF_COOKIE}=`))).toBe(true);
    // The API's own security headers are still applied.
    expect(csrf.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
  });

  it('keeps the method, headers, cookies and JSON body of a rewritten POST (sign-in with CSRF)', async () => {
    const server = instance();
    const csrfRes = await request(server).get(`/api/index?${p}=v1/auth/csrf`).expect(200);
    const token = (csrfRes.body as { csrfToken: string }).csrfToken;
    const cookie = ([] as string[]).concat(csrfRes.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');

    // Without the CSRF header the API refuses: the guard sees the real route.
    await request(server).post(`/api/index?${p}=v1/auth/login`).set('Cookie', cookie).send({ email: 'owner@example.test', password: TEST_PASSWORD }).expect(403);

    const login = await request(server)
      .post(`/api/index?${p}=v1/auth/login`)
      .set('Cookie', cookie)
      .set(CSRF_HEADER, token)
      .send({ email: 'owner@example.test', password: TEST_PASSWORD });
    expect(login.status).toBe(200);
    expect(([] as string[]).concat(login.headers['set-cookie'] ?? []).some((c) => c.startsWith('forgeops_session='))).toBe(true);
  });

  it('passes the original query string to the controller and removes the routing parameter first', async () => {
    const server = instance();
    const session = await signInThrough(server, 'owner@example.test');

    for (const url of [`/api/index?${p}=v1/projects&pageSize=1&page=1`, `/api/index?pageSize=1&${p}=v1/projects`, `/api/v1/projects?pageSize=1&${p}=v1/projects`]) {
      const res = await request(server).get(url).set('Cookie', session.cookie());
      expect(res.status, url).toBe(200);
      expect((res.body as { pageSize: number }).pageSize, url).toBe(1);
    }
    // The query really reaches validation: an out-of-range value is rejected by the controller's schema.
    const invalid = await request(server).get(`/api/index?${p}=v1/projects&pageSize=500`).set('Cookie', session.cookie());
    expect(invalid.status).toBe(400);
    expect((invalid.body as { code: string }).code).toBe('VALIDATION_FAILED');
  });

  it('answers unknown or unsafe nested paths with the API JSON 404, never the SPA', async () => {
    const server = instance();
    for (const url of [`/api/index?${p}=test/nested`, `/api/index?${p}=v1/../../etc/passwd`, `/api/index?${p}=v1/health&${p}=v1/members`]) {
      const res = await request(server).get(url);
      expect(res.status, url).toBe(404);
      expect(res.headers['content-type'], url).toMatch(/application\/json/);
      expect((res.body as { statusCode: number }).statusCode, url).toBe(404);
    }
  });
});
