import { createServer, type Server } from 'node:http';
import type { Pool } from 'pg';
import request from 'supertest';
import { expect, inject } from 'vitest';
import { CSRF_HEADER } from '@forgeops/contracts';
import { TEST_PASSWORD } from '../support/test-app';
import type { VercelHandler, VercelRuntime } from '../../src/vercel';

/** Environment of a function instance in these tests: production-like cookies, the test PostgreSQL container. */
export function functionEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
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

/** A recording stand-in for Vercel's runtime helpers. */
export function fakeRuntime() {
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

export function serve(handler: VercelHandler): Server {
  return createServer((req, res) => handler(req, res));
}

export interface WebSession {
  /** `Cookie` header value for the current cookies. */
  cookie(): string;
  csrf: string;
  /** Raw `Set-Cookie` lines of the last response passed to `keep`. */
  keep(res: request.Response): string[];
  get(path: string): request.Test;
  post(path: string): request.Test;
}

/**
 * Signs in through a function instance. Cookies are carried by hand because they are `Secure` (as in production)
 * and these tests talk plain HTTP, so a cookie jar would drop them; it also makes every attribute visible.
 */
export async function signInThrough(server: Server, email: string): Promise<WebSession> {
  const pairs = new Map<string, string>();
  const keep = (res: request.Response): string[] => {
    const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    for (const c of setCookie) {
      const [pair = ''] = c.split(';');
      const [name = '', ...value] = pair.split('=');
      pairs.set(name, value.join('='));
    }
    return setCookie;
  };
  const cookie = (): string => [...pairs].map(([n, v]) => `${n}=${v}`).join('; ');
  const csrfRes = await request(server).get('/api/v1/auth/csrf').expect(200);
  const csrf = (csrfRes.body as { csrfToken: string }).csrfToken;
  keep(csrfRes);
  const login = await request(server).post('/api/v1/auth/login').set('Cookie', cookie()).set(CSRF_HEADER, csrf).send({ email, password: TEST_PASSWORD });
  expect(login.status).toBe(200);
  keep(login);
  return {
    cookie,
    csrf,
    keep,
    get: (path) => request(server).get(`/api/v1${path}`).set('Cookie', cookie()),
    post: (path) => request(server).post(`/api/v1${path}`).set('Cookie', cookie()).set(CSRF_HEADER, csrf),
  };
}

/** A session cookie obtained from one instance, reusable against another (what a browser does across cold starts). */
export function withCookies(server: Server, cookie: string, csrf: string): Pick<WebSession, 'get' | 'post'> {
  return {
    get: (path) => request(server).get(`/api/v1${path}`).set('Cookie', cookie),
    post: (path) => request(server).post(`/api/v1${path}`).set('Cookie', cookie).set(CSRF_HEADER, csrf),
  };
}
