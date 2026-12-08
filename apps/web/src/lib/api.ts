import { API_PREFIX, CSRF_HEADER, IDEMPOTENCY_HEADER, type ApiErrorBody } from '@forgeops/contracts';

/**
 * Thin fetch wrapper for the ForgeOps API (IMPLEMENTATION_PLAN.md §4, §6).
 * - Same-origin cookies only (session cookie is HttpOnly; the SPA never sees it).
 * - Double-submit CSRF: the token from GET /auth/csrf is sent as X-CSRF-Token on every non-GET.
 * - Errors are normalised into ApiError using the standard ApiErrorBody.
 * - A 401 clears auth state and sends the user to /login?next=… via the registered handler.
 */

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly requestId: string | undefined;

  constructor(body: ApiErrorBody) {
    super(body.message);
    this.name = 'ApiError';
    this.status = body.statusCode;
    this.code = body.code;
    this.details = body.details;
    this.requestId = body.requestId;
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

/** Clearer wording for stable API error codes; the server message is used otherwise. */
const CODE_MESSAGES: Record<string, string> = {
  TEMPORAL_UNAVAILABLE:
    'The workflow engine (Temporal) is unavailable. Any execution created by this request is recorded as failed with an infrastructure error. Check System health in Settings.',
  IDEMPOTENCY_KEY_REUSED: 'This start request was already used with different details. Close the dialog and start again.',
  WORKFLOW_ARCHIVED: 'This workflow is archived and cannot be run.',
  INVALID_WORKFLOW_VERSION: 'The selected version is not a published version of this workflow.',
  EXECUTION_NOT_CANCELLABLE: 'This execution can no longer be cancelled. It may already be finishing.',
  SELF_APPROVAL_FORBIDDEN: 'You started this execution, so you cannot decide its approval. Another Owner must decide.',
  APPROVAL_ALREADY_DECIDED: 'This approval has already been decided. The page now shows the current outcome.',
  APPROVAL_EXPIRED: 'This approval request has expired and can no longer be decided.',
  EXECUTION_NOT_WAITING_FOR_APPROVAL: 'The execution is no longer waiting for this approval.',
  NO_DRAFT: 'There is no saved draft to publish. Save the draft and try again.',
  DRAFT_CHANGED: 'The draft changed since you loaded it. Reload the builder and review the latest draft before publishing.',
  INVITATION_NOT_PENDING: 'This invitation was already accepted or has expired, so it cannot be revoked. The list now shows its current status.',
  DRAFT_REVISION_CONFLICT:
    'Someone else changed this draft after you loaded it. Nothing was overwritten. Load the latest draft and re-apply your changes.',
};

/** Human-readable message for any thrown value; never includes request payloads. */
export function errorMessage(error: unknown, fallback = 'Something went wrong.'): string {
  if (isApiError(error)) return CODE_MESSAGES[error.code] ?? (error.message || fallback);
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

type QueryValue = string | number | boolean | null | undefined;

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: Record<string, QueryValue>;
  body?: unknown;
  signal?: AbortSignal;
  /** Do not trigger the global 401 redirect (login and session bootstrap). */
  skipAuthRedirect?: boolean;
  /** Sent as the Idempotency-Key header (execution start). */
  idempotencyKey?: string;
}

// ---------- 401 handling ----------
type UnauthorizedHandler = () => void;

function defaultUnauthorizedHandler(): void {
  const { pathname, search } = window.location;
  if (pathname.startsWith('/login')) return;
  window.location.assign(`/login?next=${encodeURIComponent(pathname + search)}`);
}

let unauthorizedHandler: UnauthorizedHandler = defaultUnauthorizedHandler;

/** The auth provider registers a handler that clears cached state and navigates in-app. */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler ?? defaultUnauthorizedHandler;
}

// ---------- CSRF ----------
let csrfToken: string | null = null;
let csrfInFlight: Promise<string> | null = null;

export function resetCsrfToken(): void {
  csrfToken = null;
  csrfInFlight = null;
}

export async function getCsrfToken(force = false): Promise<string> {
  if (csrfToken && !force) return csrfToken;
  if (csrfInFlight && !force) return csrfInFlight;
  csrfInFlight = (async () => {
    const res = await fetch(`${API_PREFIX}/auth/csrf`, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw await toApiError(res);
    const body = (await res.json()) as { csrfToken?: unknown };
    if (typeof body.csrfToken !== 'string' || body.csrfToken.length === 0) {
      throw new ApiError({ statusCode: 500, code: 'CSRF_UNAVAILABLE', message: 'Could not obtain a CSRF token.' });
    }
    csrfToken = body.csrfToken;
    return csrfToken;
  })();
  try {
    return await csrfInFlight;
  } finally {
    csrfInFlight = null;
  }
}

// ---------- Request ----------
export function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  const url = `${API_PREFIX}${path.startsWith('/') ? path : `/${path}`}`;
  if (!query) return url;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${url}?${qs}` : url;
}

function isErrorBody(value: unknown): value is ApiErrorBody {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ApiErrorBody).message === 'string' &&
    typeof (value as ApiErrorBody).code === 'string'
  );
}

const GENERIC_STATUS_MESSAGES: Record<number, string> = {
  400: 'The request was not valid.',
  401: 'Your session has ended. Sign in again.',
  403: 'You do not have permission to perform this action.',
  404: 'The requested item was not found.',
  409: 'The request conflicts with the current state.',
  422: 'The request could not be processed.',
  429: 'Too many requests. Wait a moment and try again.',
  503: 'The service is temporarily unavailable.',
};

async function toApiError(res: Response): Promise<ApiError> {
  let parsed: unknown;
  try {
    const text = await res.text();
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (isErrorBody(parsed)) {
    return new ApiError({ ...parsed, statusCode: typeof parsed.statusCode === 'number' ? parsed.statusCode : res.status });
  }
  return new ApiError({
    statusCode: res.status,
    code: `HTTP_${res.status}`,
    message: GENERIC_STATUS_MESSAGES[res.status] ?? `Request failed with status ${res.status}.`,
  });
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  return send<T>(path, options, false);
}

async function send<T>(path: string, options: RequestOptions, isRetry: boolean): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers[CSRF_HEADER] = await getCsrfToken(isRetry);
  if (options.idempotencyKey) headers[IDEMPOTENCY_HEADER] = options.idempotencyKey;

  let res: Response;
  try {
    res = await fetch(buildUrl(path, options.query), {
      method,
      credentials: 'same-origin',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError({ statusCode: 0, code: 'NETWORK_ERROR', message: 'Could not reach the ForgeOps API. Check your connection.' });
  }

  if (res.ok) {
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  const error = await toApiError(res);
  if (error.status === 403 && error.code === 'CSRF_INVALID' && method !== 'GET' && !isRetry) {
    // The CSRF cookie may have rotated (e.g. new browser session); fetch a fresh token once.
    return send<T>(path, options, true);
  }
  if (error.status === 401 && !options.skipAuthRedirect) {
    resetCsrfToken();
    unauthorizedHandler();
  }
  throw error;
}

export const api = {
  get: <T>(path: string, query?: Record<string, QueryValue>, opts: Omit<RequestOptions, 'method' | 'query'> = {}) =>
    apiRequest<T>(path, { ...opts, method: 'GET', query }),
  post: <T>(path: string, body?: unknown, opts: Omit<RequestOptions, 'method' | 'body'> = {}) =>
    apiRequest<T>(path, { ...opts, method: 'POST', body }),
  put: <T>(path: string, body?: unknown, opts: Omit<RequestOptions, 'method' | 'body'> = {}) =>
    apiRequest<T>(path, { ...opts, method: 'PUT', body }),
  patch: <T>(path: string, body?: unknown, opts: Omit<RequestOptions, 'method' | 'body'> = {}) =>
    apiRequest<T>(path, { ...opts, method: 'PATCH', body }),
  delete: <T>(path: string, opts: Omit<RequestOptions, 'method'> = {}) => apiRequest<T>(path, { ...opts, method: 'DELETE' }),
};

/** Some list endpoints may return a bare array or a Page; normalise to an array. */
export function itemsOf<T>(value: T[] | { items: T[] } | null | undefined): T[] {
  if (!value) return [];
  return Array.isArray(value) ? value : value.items;
}

export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}
