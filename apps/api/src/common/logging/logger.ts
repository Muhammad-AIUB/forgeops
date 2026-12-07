import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Params } from 'nestjs-pino';
import type { AppConfig } from '../config/config';

const REQUEST_ID = /^[A-Za-z0-9._-]{8,100}$/;

/**
 * Vercel Deployment Protection bypass secret. Vercel tooling (`vercel curl`, automation) sends it as a header or a
 * query parameter, and the platform forwards both to the function, so pino-http would log it from `req.headers`,
 * `req.query` and `req.url`. Compared case-insensitively after percent-decoding.
 */
const SENSITIVE_QUERY_PARAMS = new Set(['x-vercel-protection-bypass']);
const REDACTED = '[redacted]';

/**
 * Pino structured JSON logs (ADR-019). Credentials, cookies and tokens are redacted;
 * every request gets a correlation id (incoming `x-request-id` if well-formed, otherwise a UUID).
 */
export function loggerParams(config: AppConfig): Params {
  return {
    pinoHttp: {
      level: config.LOG_LEVEL,
      genReqId: (req: IncomingMessage, res) => {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      redact: {
        paths: [
          'req.headers.cookie',
          'req.headers.authorization',
          'req.headers["x-csrf-token"]',
          // Vercel platform credentials forwarded to the function: the Deployment Protection bypass secret, the
          // OIDC token (a signed JWT that cloud providers accept when OIDC federation is set up) and the proxy
          // signature, which `forwarded` repeats in its `sig=` field.
          'req.headers["x-vercel-protection-bypass"]',
          'req.headers["x-vercel-oidc-token"]',
          'req.headers["x-vercel-proxy-signature"]',
          'req.headers.forwarded',
          'res.headers["set-cookie"]',
          '*.password',
          '*.currentPassword',
          '*.newPassword',
          '*.initialPassword',
          '*.token',
          '*.passwordHash',
        ],
        censor: REDACTED,
      },
      // `redact` cannot rewrite part of a string, so the bypass secret is removed from the logged URL here.
      // The serializer receives pino's own copy of the request; the live request is never changed.
      serializers: {
        req: (req: { url?: unknown; query?: unknown }) => {
          if (typeof req.url === 'string') req.url = redactUrlQuery(req.url);
          // pino's copy shares `query` with the live request, so it is replaced by a redacted copy, never edited.
          if (req.query && typeof req.query === 'object') req.query = redactQueryObject(req.query as Record<string, unknown>);
          return req;
        },
      },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
      autoLogging: { ignore: (req) => req.url === '/api/v1/health' },
    },
  };
}

/** Replaces the value of every sensitive query parameter with `[redacted]`; all other bytes are kept in order. */
export function redactUrlQuery(url: string): string {
  const queryStart = url.indexOf('?');
  if (queryStart === -1) return url;
  const hashStart = url.indexOf('#', queryStart);
  const queryEnd = hashStart === -1 ? url.length : hashStart;
  const parts = url.slice(queryStart + 1, queryEnd).split('&');
  let changed = false;
  const kept = parts.map((part) => {
    const eq = part.indexOf('=');
    const key = eq === -1 ? part : part.slice(0, eq);
    if (!SENSITIVE_QUERY_PARAMS.has(decodeKey(key).toLowerCase())) return part;
    changed = true;
    return `${key}=${REDACTED}`;
  });
  return changed ? `${url.slice(0, queryStart + 1)}${kept.join('&')}${url.slice(queryEnd)}` : url;
}

/** Copy of a parsed query object with every sensitive parameter's value replaced (name compared case-insensitively). */
export function redactQueryObject(query: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(query);
  if (!keys.some((k) => SENSITIVE_QUERY_PARAMS.has(k.toLowerCase()))) return query;
  return Object.fromEntries(keys.map((k) => [k, SENSITIVE_QUERY_PARAMS.has(k.toLowerCase()) ? REDACTED : query[k]]));
}

function decodeKey(key: string): string {
  try {
    return decodeURIComponent(key.replace(/\+/g, ' '));
  } catch {
    return key;
  }
}
