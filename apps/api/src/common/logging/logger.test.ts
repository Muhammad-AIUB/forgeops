import { Writable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import pinoHttp, { type Options as PinoHttpOptions } from 'pino-http';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../config/config';
import { loggerParams, redactQueryObject, redactUrlQuery } from './logger';

const SECRET = 'bypass-secret-value-0123456789';

/** Runs one request through pino-http configured exactly as the API configures it and returns the log line. */
function logOneRequest(url: string, headers: Record<string, string>): string {
  const params = loggerParams({ LOG_LEVEL: 'info' } as AppConfig);
  const options = params.pinoHttp as PinoHttpOptions;
  let output = '';
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      output += chunk.toString();
      done();
    },
  });
  const middleware = pinoHttp({ ...options, logger: pino({ level: 'info', redact: options.redact }, sink) });
  const req = { method: 'GET', url, headers, socket: {} } as unknown as IncomingMessage & { query?: unknown };
  // Express parses the query string into req.query, which pino copies into the log.
  req.query = Object.fromEntries(new URLSearchParams(url.split('?')[1] ?? ''));
  const listeners: Record<string, () => void> = {};
  const res = {
    statusCode: 200,
    setHeader: () => undefined,
    getHeaders: () => ({}),
    on: (event: string, fn: () => void) => (listeners[event] = fn),
    once: (event: string, fn: () => void) => (listeners[event] = fn),
    removeListener: () => undefined,
    off: () => undefined,
  } as unknown as ServerResponse;
  middleware(req, res);
  listeners.finish?.();
  return output;
}

describe('API request logging', () => {
  it('never writes Vercel credentials (bypass secret, OIDC token, proxy signature) from headers, the query string or the URL', () => {
    const line = logOneRequest(`/api/v1/projects?pageSize=1&x-vercel-protection-bypass=${SECRET}&x-vercel-set-bypass-cookie=true`, {
      'x-vercel-protection-bypass': SECRET,
      'x-vercel-oidc-token': `oidc-${SECRET}`,
      'x-vercel-proxy-signature': `Bearer proxy-${SECRET}`,
      forwarded: `for=192.0.2.1;host=example.test;proto=https;sig=${SECRET}`,
      host: 'example.test',
    });
    expect(line).not.toBe('');
    expect(line).not.toContain(SECRET);
    const entry = JSON.parse(line) as { req: { url: string; headers: Record<string, string>; query: Record<string, string> } };
    for (const header of ['x-vercel-protection-bypass', 'x-vercel-oidc-token', 'x-vercel-proxy-signature', 'forwarded']) {
      expect(entry.req.headers[header]).toBe('[redacted]');
    }
    expect(entry.req.headers.host).toBe('example.test');
    expect(entry.req.query['x-vercel-protection-bypass']).toBe('[redacted]');
    expect(entry.req.url).toBe('/api/v1/projects?pageSize=1&x-vercel-protection-bypass=[redacted]&x-vercel-set-bypass-cookie=true');
    expect(entry.req.query.pageSize).toBe('1');
  });

  it('redacts a differently cased query parameter and leaves the live request untouched', () => {
    const query = { 'X-Vercel-Protection-Bypass': SECRET, pageSize: '1' };
    expect(redactQueryObject(query)).toEqual({ 'X-Vercel-Protection-Bypass': '[redacted]', pageSize: '1' });
    expect(query['X-Vercel-Protection-Bypass']).toBe(SECRET);
    const plain = { pageSize: '1' };
    expect(redactQueryObject(plain)).toBe(plain);
  });
});

describe('redactUrlQuery', () => {
  it('returns URLs without a sensitive parameter unchanged', () => {
    expect(redactUrlQuery('/api/v1/health')).toBe('/api/v1/health');
    expect(redactUrlQuery('/api/v1/projects?pageSize=1&page=2')).toBe('/api/v1/projects?pageSize=1&page=2');
  });

  it('redacts the bypass value however the name is encoded or repeated, and keeps everything else', () => {
    expect(redactUrlQuery(`/a?x-vercel-protection-bypass=${SECRET}`)).toBe('/a?x-vercel-protection-bypass=[redacted]');
    expect(redactUrlQuery(`/a?X-Vercel-Protection-Bypass=${SECRET}&b=1`)).toBe('/a?X-Vercel-Protection-Bypass=[redacted]&b=1');
    expect(redactUrlQuery(`/a?x%2Dvercel-protection-bypass=${SECRET}`)).toBe('/a?x%2Dvercel-protection-bypass=[redacted]');
    expect(redactUrlQuery(`/a?x-vercel-protection-bypass=${SECRET}&x-vercel-protection-bypass=${SECRET}#f`)).toBe(
      '/a?x-vercel-protection-bypass=[redacted]&x-vercel-protection-bypass=[redacted]#f',
    );
  });
});
