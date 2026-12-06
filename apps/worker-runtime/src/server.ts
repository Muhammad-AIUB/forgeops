import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { REGISTRY_VERSION } from '@forgeops/contracts';
import { JobProcessor, JobRejection } from './job-processor';

/** Request body limit: 256 KB input plus envelope overhead. */
export const MAX_BODY_BYTES = 300 * 1024;
/** Concurrent jobs; further requests get 503 so a flood cannot exhaust the process. */
export const MAX_CONCURRENT_JOBS = 32;
/** Open connections; beyond this the server refuses new sockets (slow or idle clients cannot pile up). */
export const MAX_CONNECTIONS = 2 * MAX_CONCURRENT_JOBS;
/**
 * Time allowed to receive the whole request body. `requestTimeout` is disabled because core.wait may run
 * for minutes, so without this a client that sends its body slowly could hold a connection indefinitely
 * (ADR-021 security assessment F-08).
 */
export const BODY_TIMEOUT_MS = 10_000;

export interface ServerOptions {
  bodyTimeoutMs?: number;
}

class BodyTooLarge extends Error {}
class BodyTimeout extends Error {}

/**
 * Plain `node:http` server (no framework). Routes:
 * - POST /jobs   signed one-time job → signed result (ADR-021 §4.1: the result returns in the response)
 * - GET /healthz `{ status, registryVersion }` only.
 * Errors are `{ error: <code> }` with no stack traces or input echoes.
 */
export function createWorkerRuntimeServer(
  processor: JobProcessor,
  log: (msg: string) => void = () => undefined,
  options: ServerOptions = {},
): Server {
  const bodyTimeoutMs = options.bodyTimeoutMs ?? BODY_TIMEOUT_MS;
  let active = 0;
  const shutdown = new AbortController();

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'INTERNAL_ERROR' });
      else res.destroy();
    });
  });
  server.on('close', () => shutdown.abort());
  server.requestTimeout = 0; // core.wait may legitimately take up to 300 s; the client enforces its own timeout.
  server.headersTimeout = 10_000;
  server.maxConnections = MAX_CONNECTIONS;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0];
    if (path === '/healthz') {
      if (req.method !== 'GET') return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return send(res, 200, { status: 'ok', registryVersion: REGISTRY_VERSION });
    }
    if (path !== '/jobs') return send(res, 404, { error: 'NOT_FOUND' });
    if (req.method !== 'POST') return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    const contentType = req.headers['content-type'] ?? '';
    if (!contentType.toLowerCase().startsWith('application/json')) return send(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE' });

    let raw: string;
    try {
      raw = await readBody(req, MAX_BODY_BYTES, bodyTimeoutMs);
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        send(res, 413, { error: 'PAYLOAD_TOO_LARGE' }, true);
        return;
      }
      if (err instanceof BodyTimeout) {
        send(res, 408, { error: 'BODY_TIMEOUT' }, true);
        req.destroy();
        return;
      }
      return send(res, 400, { error: 'INVALID_BODY' });
    }

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return send(res, 400, { error: 'INVALID_JSON' });
    }

    if (active >= MAX_CONCURRENT_JOBS) return send(res, 503, { error: 'BUSY' });
    active += 1;
    // Aborted when the Control Plane Worker disconnects (e.g. its activity was cancelled) or on shutdown.
    const jobAbort = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) jobAbort.abort();
    };
    res.on('close', onClose);
    const onShutdown = (): void => jobAbort.abort();
    shutdown.signal.addEventListener('abort', onShutdown, { once: true });
    try {
      const result = await processor.process(body, jobAbort.signal);
      log(`job ${result.payload.jobId} ${result.payload.outcome}`);
      send(res, 200, result);
    } catch (err) {
      if (err instanceof JobRejection) {
        log(`job rejected: ${err.code}`);
        return send(res, err.status, { error: err.code });
      }
      throw err;
    } finally {
      active -= 1;
      shutdown.signal.removeEventListener('abort', onShutdown);
    }
  }

  return server;
}

function readBody(req: IncomingMessage, limit: number, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    const timer = setTimeout(() => {
      if (failed) return;
      failed = true;
      reject(new BodyTimeout());
    }, timeoutMs);
    timer.unref();
    req.on('data', (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        clearTimeout(timer);
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      clearTimeout(timer);
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      if (!failed) {
        failed = true;
        reject(err);
      }
    });
  });
}

function send(res: ServerResponse, status: number, body: unknown, closeConnection = false): void {
  if (res.headersSent) return;
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(json),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(closeConnection ? { connection: 'close' } : {}),
  });
  res.end(json);
}
