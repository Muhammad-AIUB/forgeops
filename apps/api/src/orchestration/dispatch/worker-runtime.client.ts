import { Inject, Injectable } from '@nestjs/common';
import type { SignedJob } from '@forgeops/contracts';
import { APP_CONFIG, type AppConfig } from '../../common/config/config';

/** Raw HTTP answer from the Worker Runtime. The body is untrusted until verified. */
export interface WorkerRuntimeResponse {
  status: number;
  body: unknown;
}

/** Transport failure (unreachable, refused, timed out, unreadable body). Retryable (ADR-021 §4.8). */
export class WorkerRuntimeTransportError extends Error {
  constructor(readonly reason: 'unreachable' | 'timeout' | 'aborted' | 'too_large') {
    super(`Worker Runtime request failed (${reason})`);
    this.name = 'WorkerRuntimeTransportError';
  }
}

/** Maximum accepted response size: 256 KB output + envelope, logs and signature. */
export const MAX_RESPONSE_BYTES = 400 * 1024;

/**
 * Sends one signed job to `${WORKER_RUNTIME_URL}/jobs` (synchronous request/response, ADR-021 §4.1).
 * Never retries by itself: retries belong to Temporal so each try gets a new jobId.
 */
@Injectable()
export class WorkerRuntimeClient {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async postJob(job: SignedJob, options: { timeoutMs: number; signal?: AbortSignal }): Promise<WorkerRuntimeResponse> {
    const url = new URL('/jobs', this.config.WORKER_RUNTIME_URL).toString();
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(job),
        signal,
        redirect: 'error',
      });
    } catch {
      throw new WorkerRuntimeTransportError(timeout.aborted ? 'timeout' : options.signal?.aborted ? 'aborted' : 'unreachable');
    }

    let text: string;
    try {
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
        await response.body?.cancel();
        throw new WorkerRuntimeTransportError('too_large');
      }
      text = await readCapped(response, MAX_RESPONSE_BYTES);
    } catch (err) {
      if (err instanceof WorkerRuntimeTransportError) throw err;
      throw new WorkerRuntimeTransportError(timeout.aborted ? 'timeout' : 'unreachable');
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) throw new WorkerRuntimeTransportError('too_large');

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: response.status, body };
  }
}

/**
 * Reads the response body with a running byte cap (security review L5): a chunked response without
 * Content-Length cannot make the Control Plane Worker buffer an unbounded body.
 */
async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new WorkerRuntimeTransportError('too_large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
