import { describe, expect, it, vi } from 'vitest';
import { ApiError, api, errorMessage, setUnauthorizedHandler } from './api';
import { apiError, mockApi, reply } from '../test/utils';

describe('api client', () => {
  it('fetches a CSRF token once and sends it on every non-GET request', async () => {
    const mock = mockApi({ 'POST /projects': { id: 'p1' }, 'PATCH /projects/p1': { id: 'p1' }, 'GET /projects': { items: [] } });

    await api.get('/projects');
    expect(mock.callsTo('GET', '/auth/csrf')).toHaveLength(0);
    expect(mock.calls[0]?.headers['x-csrf-token']).toBeUndefined();

    await api.post('/projects', { name: 'A' });
    await api.patch('/projects/p1', { name: 'B' });

    expect(mock.callsTo('GET', '/auth/csrf')).toHaveLength(1);
    expect(mock.callsTo('POST', '/projects')[0]?.headers['x-csrf-token']).toBe('test-csrf-token');
    expect(mock.callsTo('PATCH', '/projects/p1')[0]?.headers['x-csrf-token']).toBe('test-csrf-token');
    expect(mock.fetch.mock.calls.every(([, init]) => init?.credentials === 'same-origin')).toBe(true);
  });

  it('refreshes the CSRF token once and retries after CSRF_INVALID', async () => {
    let attempts = 0;
    const mock = mockApi({
      'POST /approvals/a1/approve': () => {
        attempts += 1;
        return attempts === 1 ? apiError(403, 'CSRF_INVALID', 'Missing or invalid CSRF token') : { id: 'a1' };
      },
    });
    await expect(api.post('/approvals/a1/approve', {})).resolves.toEqual({ id: 'a1' });
    expect(mock.callsTo('GET', '/auth/csrf')).toHaveLength(2);
  });

  it('parses the standard error body into ApiError', async () => {
    mockApi({ 'POST /workflows': apiError(409, 'NAME_TAKEN', 'A workflow with this name exists', { field: 'name' }) });
    const error = await api.post('/workflows', { name: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    const e = error as ApiError;
    expect(e.status).toBe(409);
    expect(e.code).toBe('NAME_TAKEN');
    expect(e.message).toBe('A workflow with this name exists');
    expect(e.details).toEqual({ field: 'name' });
    expect(e.requestId).toBe('req-test');
  });

  it('falls back to a generic message when the error body is not JSON', async () => {
    mockApi({ 'GET /dashboard/summary': () => new Response('<html>Bad gateway</html>', { status: 502 }) });
    const e = (await api.get('/dashboard/summary').catch((x: unknown) => x)) as ApiError;
    expect(e.status).toBe(502);
    expect(e.code).toBe('HTTP_502');
    expect(errorMessage(e)).toMatch(/status 502/);
  });

  it('maps known error codes to clearer messages', async () => {
    mockApi({ 'POST /approvals/a1/approve': apiError(403, 'SELF_APPROVAL_FORBIDDEN', 'forbidden') });
    const e = await api.post('/approvals/a1/approve', {}).catch((x: unknown) => x);
    expect(errorMessage(e)).toMatch(/another owner must decide/i);
  });

  it('calls the unauthorized handler on 401 (redirect to login)', async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    mockApi({ 'GET /workflows': apiError(401, 'UNAUTHENTICATED', 'Authentication required') });
    await expect(api.get('/workflows')).rejects.toMatchObject({ status: 401 });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('does not redirect when the caller opts out (login, session bootstrap)', async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    mockApi({ 'GET /auth/me': apiError(401, 'UNAUTHENTICATED', 'Authentication required') });
    await expect(api.get('/auth/me', undefined, { skipAuthRedirect: true })).rejects.toMatchObject({ status: 401 });
    expect(handler).not.toHaveBeenCalled();
  });

  it('sends the Idempotency-Key header and omits empty query values', async () => {
    const mock = mockApi({ 'POST /workflows/w1/executions': reply(202, { executionId: 'e1', workflowVersionId: 'v1' }), 'GET /executions': { items: [] } });
    await api.post('/workflows/w1/executions', { workflowVersionId: 'v1' }, { idempotencyKey: 'key-123' });
    expect(mock.callsTo('POST', '/workflows/w1/executions')[0]?.headers['idempotency-key']).toBe('key-123');
    await api.get('/executions', { status: '', page: 2, workflowId: undefined });
    expect(mock.callsTo('GET', '/executions')[0]?.query.toString()).toBe('page=2');
  });
});
