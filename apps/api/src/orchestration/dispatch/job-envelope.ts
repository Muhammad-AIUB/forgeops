import { createHash, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import {
  DISPATCH_PROTOCOL_VERSION,
  FORBIDDEN_OUTPUT_KEYS,
  JOB_TTL_SECONDS,
  MAX_JOB_INPUT_BYTES,
  MAX_RESULT_OUTPUT_BYTES,
  WORKER_RUNTIME_AUDIENCE,
  canonicalJson,
  resultPayloadSchema,
  type ActivityDefinition,
  type JobPayload,
  type ResultPayload,
  type SignedJob,
} from '@forgeops/contracts';

/**
 * Job signing and result verification for Control Plane → Worker Runtime dispatch (ADR-021 §4).
 * Pure functions (no I/O) so the security checks are unit-testable. Times are epoch milliseconds.
 */

export interface BuildJobInput {
  executionId: string;
  stepId: string;
  attempt: number;
  activityType: string;
  activityVersion: number;
  registryVersion: string;
  input: Record<string, unknown>;
  now: number;
  jobId?: string;
}

export class JobInputTooLargeError extends Error {
  constructor() {
    super(`Step input exceeds ${MAX_JOB_INPUT_BYTES} bytes`);
    this.name = 'JobInputTooLargeError';
  }
}

/** Builds a one-time job payload. A new random jobId per dispatch try (ADR-021 §4.3). */
export function buildJobPayload(input: BuildJobInput): JobPayload {
  if (Buffer.byteLength(canonicalJson(input.input), 'utf8') > MAX_JOB_INPUT_BYTES) throw new JobInputTooLargeError();
  return {
    protocolVersion: DISPATCH_PROTOCOL_VERSION,
    jobId: input.jobId ?? randomUUID(),
    executionId: input.executionId,
    stepId: input.stepId,
    attempt: input.attempt,
    activityType: input.activityType,
    activityVersion: input.activityVersion,
    registryVersion: input.registryVersion,
    input: input.input,
    issuedAt: input.now,
    expiresAt: input.now + JOB_TTL_SECONDS * 1000,
    audience: WORKER_RUNTIME_AUDIENCE,
  };
}

export function signJob(payload: JobPayload, controlPlanePrivateKey: KeyObject): SignedJob {
  const signature = sign(null, Buffer.from(canonicalJson(payload), 'utf8'), controlPlanePrivateKey).toString('base64');
  return { payload, signature };
}

/** SHA-256 hex of canonicalJson(job payload) (ADR-021 §4.4). */
export function hashJob(payload: JobPayload): string {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

/** Which §4.5 check failed. Safe to store in audit metadata (no payload content). */
export type ResultCheck =
  | 'envelope'
  | 'signature'
  | 'correlation'
  | 'job_hash'
  | 'outcome'
  | 'output_size'
  | 'output_schema'
  | 'forbidden_output_key';

export class InvalidResultError extends Error {
  constructor(readonly check: ResultCheck) {
    super(`Worker Runtime result rejected (${check})`);
    this.name = 'InvalidResultError';
  }
}

/**
 * Verifies a Worker Runtime response in ADR-021 §4.5 order:
 * 1. Worker Runtime Ed25519 signature; 2. correlation fields + jobHash; 3. outcome (+ failure category);
 * 4. output size and activity result schema; 5. no control-data keys in output.
 * Throws InvalidResultError on the first failed check. Returns the parsed payload otherwise.
 */
export function verifyResult(
  body: unknown,
  job: JobPayload,
  activity: Pick<ActivityDefinition, 'resultSchema'>,
  /** The active Worker Runtime public key, or [active, previous] during a key rotation (F-06). */
  workerRuntimePublicKey: KeyObject | readonly KeyObject[],
): ResultPayload {
  if (!isRecord(body) || !isRecord(body.payload) || typeof body.signature !== 'string' || Object.keys(body).length !== 2) {
    throw new InvalidResultError('envelope');
  }
  const raw = body.payload;

  // 1. Authenticity.
  const keys: readonly KeyObject[] = Array.isArray(workerRuntimePublicKey) ? workerRuntimePublicKey : [workerRuntimePublicKey as KeyObject];
  const signed = canonicalJson(raw);
  const signature = body.signature;
  if (keys.length === 0 || !keys.some((key) => verifySignature(signed, signature, key))) {
    throw new InvalidResultError('signature');
  }

  // 2. Correlation to the job sent in this request.
  if (raw.jobId !== job.jobId || raw.executionId !== job.executionId || raw.stepId !== job.stepId || raw.attempt !== job.attempt) {
    throw new InvalidResultError('correlation');
  }
  if (raw.jobHash !== hashJob(job)) throw new InvalidResultError('job_hash');

  // 3. Outcome and overall shape (failure category from FAILURE_HANDLING.md).
  const parsed = resultPayloadSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidResultError('outcome');
  const result = parsed.data;
  if (result.outcome === 'failed' && !result.failure) throw new InvalidResultError('outcome');
  if (result.outcome === 'succeeded' && (result.failure || result.output === undefined)) throw new InvalidResultError('outcome');

  // 4. Output: size, then the registered result schema for this activity type and version.
  if (result.output !== undefined) {
    if (Buffer.byteLength(canonicalJson(result.output), 'utf8') > MAX_RESULT_OUTPUT_BYTES) {
      throw new InvalidResultError('output_size');
    }
    if (!activity.resultSchema.safeParse(result.output).success) throw new InvalidResultError('output_schema');
    // 5. Control data is never accepted inside output (at any depth).
    if (containsForbiddenKey(result.output, 0)) throw new InvalidResultError('forbidden_output_key');
  }
  return result;
}

const FORBIDDEN = new Set<string>(FORBIDDEN_OUTPUT_KEYS);

function containsForbiddenKey(value: unknown, depth: number): boolean {
  if (depth > 32) return true; // pathological nesting is treated as invalid
  if (Array.isArray(value)) return value.some((v) => containsForbiddenKey(v, depth + 1));
  if (isRecord(value)) {
    return Object.entries(value).some(([k, v]) => FORBIDDEN.has(k) || containsForbiddenKey(v, depth + 1));
  }
  return false;
}

function verifySignature(data: string, signatureB64: string, key: KeyObject): boolean {
  try {
    const signature = Buffer.from(signatureB64, 'base64');
    if (signature.length !== 64) return false;
    return verify(null, Buffer.from(data, 'utf8'), key, signature);
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
