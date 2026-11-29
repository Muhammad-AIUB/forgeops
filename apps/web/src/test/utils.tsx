import type { ReactElement } from 'react';
import { render } from '@testing-library/react';
import { RouterProvider, createMemoryRouter, type RouteObject } from 'react-router';
import { QueryClient } from '@tanstack/react-query';
import { vi } from 'vitest';
import { API_PREFIX } from '@forgeops/contracts';
import { AppProviders } from '../app/AppProviders';
import { routes as appRoutes } from '../app/router';

export interface RecordedCall {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
}

export interface MockReply {
  __reply: true;
  status: number;
  body?: unknown;
}
export type Handler = (call: RecordedCall) => unknown;

export function reply(status: number, body?: unknown): MockReply {
  return { __reply: true, status, body };
}

export function apiError(status: number, code: string, message: string, details?: unknown): MockReply {
  return reply(status, { statusCode: status, code, message, details, requestId: 'req-test' });
}

function isReply(v: unknown): v is MockReply {
  return typeof v === 'object' && v !== null && (v as MockReply).__reply === true;
}

/**
 * Stubs global fetch for API calls (tests only). Keys are "METHOD /path" without the /api/v1
 * prefix and query string. Values are a JSON body (200) or a handler. Unmatched calls get 404.
 */
export function mockApi(handlers: Record<string, unknown>) {
  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : url.pathname;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const call: RecordedCall = { method, path, query: url.searchParams, body, headers };
    calls.push(call);

    const key = `${method} ${path}`;
    let result: unknown;
    if (key in handlers) {
      const h = handlers[key];
      result = typeof h === 'function' ? await (h as Handler)(call) : h;
    } else if (key === 'GET /auth/csrf') {
      result = { csrfToken: 'test-csrf-token' };
    } else {
      result = apiError(404, 'NOT_FOUND', `No mock for ${key}`);
    }
    if (result instanceof Response) return result;
    const status = isReply(result) ? result.status : 200;
    const payload = isReply(result) ? result.body : result;
    if (payload === undefined) return new Response(null, { status: status === 200 ? 204 : status });
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    fetch: fetchMock,
    calls,
    callsTo: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path),
  };
}

export function testQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 }, mutations: { retry: false } } });
}

/** Renders the real route table at `path` inside the app providers. */
export function renderApp(path: string, opts: { routes?: RouteObject[] } = {}) {
  const router = createMemoryRouter(opts.routes ?? appRoutes, { initialEntries: [path] });
  const client = testQueryClient();
  const utils = render(
    <AppProviders client={client}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { ...utils, router, client };
}

/** Renders a standalone element with providers and a router (component tests). */
export function renderWithProviders(ui: ReactElement, path = '/') {
  return renderApp(path, { routes: [{ path: '*', element: ui }] });
}
