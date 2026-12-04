import { createHash, sign, verify, type KeyObject } from 'node:crypto';
import {
  ACTIVITY_REGISTRY,
  DISPATCH_PROTOCOL_VERSION,
  JOB_TTL_SECONDS,
  MAX_RESULT_OUTPUT_BYTES,
  REGISTRY_VERSION,
  WORKER_RUNTIME_AUDIENCE,
  canonicalJson,
  jobPayloadSchema,
  type ActivityDefinition,
  type JobPayload,
  type ResultPayload,
  type SignedResult,
} from '@forgeops/contracts';
import { ACTIVITY_IMPLEMENTATIONS, implementationKey, type ActivityImplementation, type ActivityOutcome } from './activities';

/** Allowed clock skew between the Control Plane Worker and the Worker Runtime. */
export const CLOCK_SKEW_MS = 5_000;
/** Upper bound of remembered jobIds; beyond it new jobs are refused rather than weakening replay protection. */
export const MAX_REPLAY_CACHE_ENTRIES = 100_000;

export type RejectionCode =
  | 'INVALID_ENVELOPE'
  | 'INVALID_SIGNATURE'
  | 'WRONG_AUDIENCE'
  | 'UNSUPPORTED_PROTOCOL'
  | 'JOB_EXPIRED'
  | 'JOB_NOT_YET_VALID'
  | 'INVALID_VALIDITY_WINDOW'
  | 'JOB_REPLAYED'
  | 'REGISTRY_VERSION_MISMATCH'
  | 'ACTIVITY_NOT_ALLOWED'
  | 'ACTIVITY_UNAVAILABLE'
  | 'INVALID_INPUT'
  | 'JOB_PREDATES_RUNTIME'
  | 'BUSY';

export class JobRejection extends Error {
  constructor(
    readonly status: number,
    readonly code: RejectionCode,
  ) {
    super(code);
    this.name = 'JobRejection';
  }
}

export interface JobProcessorOptions {
  /** Active Control Plane public key, or [active, previous] during a key rotation (F-06). */
  controlPlanePublicKey: KeyObject | readonly KeyObject[];
  workerRuntimePrivateKey: KeyObject;
  now?: () => number;
  /**
   * Start time of this process (epoch ms, this process's clock). Jobs issued at or before
   * `startedAt + CLOCK_SKEW_MS` are refused (restart fence, F-02). Defaults to `now()` at construction.
   */
  startedAt?: number;
  registry?: readonly ActivityDefinition[];
  registryVersion?: string;
  implementations?: ReadonlyMap<string, ActivityImplementation>;
}

/**
 * Verifies one-time signed jobs and runs allowlisted activities (ADR-021 §4.3).
 *
 * Check order: envelope shape → Control Plane signature (before any other field is trusted) → payload
 * schema/audience → validity window → Registry version + allowlist → replay cache → input schema.
 * Every rejection is a stable, non-sensitive code; no stack traces or input values are returned.
 * Times are epoch milliseconds.
 */
export class JobProcessor {
  private readonly now: () => number;
  private readonly registry: readonly ActivityDefinition[];
  private readonly registryVersion: string;
  private readonly implementations: ReadonlyMap<string, ActivityImplementation>;
  private readonly controlPlanePublicKeys: readonly KeyObject[];
  /**
   * jobId → expiresAt. In memory. It is complete for this process because of the restart fence: a job
   * issued before this process started can never be accepted, so the jobs that could be replayed into
   * this process are exactly the ones this map has seen (F-02). It is not shared between instances:
   * running more than one Worker Runtime instance for the same audience is not supported (R-03).
   */
  private readonly seenJobs = new Map<string, number>();
  /** Jobs issued at or before this instant (Control Plane clock, within CLOCK_SKEW_MS) are refused. */
  readonly notIssuedBefore: number;

  constructor(private readonly options: JobProcessorOptions) {
    this.now = options.now ?? Date.now;
    const keys = options.controlPlanePublicKey;
    this.controlPlanePublicKeys = isKeyList(keys) ? [...keys] : [keys];
    if (this.controlPlanePublicKeys.length < 1 || this.controlPlanePublicKeys.length > 2) {
      throw new Error('JobProcessor needs one active and at most one previous Control Plane public key');
    }
    this.notIssuedBefore = (options.startedAt ?? this.now()) + CLOCK_SKEW_MS;
    this.registry = options.registry ?? ACTIVITY_REGISTRY;
    this.registryVersion = options.registryVersion ?? REGISTRY_VERSION;
    this.implementations = options.implementations ?? ACTIVITY_IMPLEMENTATIONS;
  }

  /** Validates the job and reserves its jobId. Throws JobRejection. */
  authorize(body: unknown): { payload: JobPayload; activity: ActivityDefinition; input: Record<string, unknown>; implementation: ActivityImplementation } {
    // 1. Envelope shape (only enough to verify the signature).
    if (!isRecord(body) || !isRecord(body.payload) || typeof body.signature !== 'string' || body.signature.length > 200) {
      throw new JobRejection(400, 'INVALID_ENVELOPE');
    }
    const extraKeys = Object.keys(body).filter((k) => k !== 'payload' && k !== 'signature');
    if (extraKeys.length > 0) throw new JobRejection(400, 'INVALID_ENVELOPE');

    // 2. Signature over the canonical payload bytes, verified with the Control Plane public key(s).
    const signed = canonicalJson(body.payload);
    const signature = body.signature;
    if (!this.controlPlanePublicKeys.some((key) => verifySignature(signed, signature, key))) {
      throw new JobRejection(401, 'INVALID_SIGNATURE');
    }

    // 3. Payload schema. Audience and protocol get distinct codes.
    const raw = body.payload;
    if (raw.audience !== WORKER_RUNTIME_AUDIENCE) throw new JobRejection(403, 'WRONG_AUDIENCE');
    if (raw.protocolVersion !== DISPATCH_PROTOCOL_VERSION) throw new JobRejection(400, 'UNSUPPORTED_PROTOCOL');
    const parsed = jobPayloadSchema.safeParse(raw);
    if (!parsed.success) throw new JobRejection(400, 'INVALID_ENVELOPE');
    const payload = parsed.data;

    // 4. Validity window.
    const now = this.now();
    if (payload.expiresAt <= payload.issuedAt || payload.expiresAt - payload.issuedAt > JOB_TTL_SECONDS * 1000) {
      throw new JobRejection(403, 'INVALID_VALIDITY_WINDOW');
    }
    if (now > payload.expiresAt + CLOCK_SKEW_MS) throw new JobRejection(403, 'JOB_EXPIRED');
    if (payload.issuedAt > now + CLOCK_SKEW_MS) throw new JobRejection(403, 'JOB_NOT_YET_VALID');
    // Restart fence (F-02): a job issued before this process started may already have run in a previous
    // process whose replay cache is gone. Refusing it keeps a restart from re-opening the replay window.
    // 503 is transient for the Control Plane Worker, which retries with a new jobId.
    if (payload.issuedAt <= this.notIssuedBefore) throw new JobRejection(503, 'JOB_PREDATES_RUNTIME');

    // 5. Registry version and allowlist.
    if (payload.registryVersion !== this.registryVersion) throw new JobRejection(409, 'REGISTRY_VERSION_MISMATCH');
    const activity = this.registry.find((a) => a.type === payload.activityType && a.version === payload.activityVersion);
    if (!activity) throw new JobRejection(403, 'ACTIVITY_NOT_ALLOWED');
    if (activity.availability.status !== 'available') throw new JobRejection(403, 'ACTIVITY_UNAVAILABLE');
    const implementation = this.implementations.get(implementationKey(activity.type, activity.version));
    if (!implementation) throw new JobRejection(403, 'ACTIVITY_UNAVAILABLE');

    // 6. One-time authorization: a jobId is accepted at most once until it expires.
    this.pruneReplayCache(now);
    if (this.seenJobs.has(payload.jobId)) throw new JobRejection(409, 'JOB_REPLAYED');
    if (this.seenJobs.size >= MAX_REPLAY_CACHE_ENTRIES) throw new JobRejection(503, 'BUSY');
    this.seenJobs.set(payload.jobId, payload.expiresAt + CLOCK_SKEW_MS);

    // 7. Input against the Registry input schema (the control plane validated too; never trust it blindly).
    const input = activity.inputSchema.safeParse(payload.input);
    if (!input.success || !isRecord(input.data)) throw new JobRejection(422, 'INVALID_INPUT');

    return { payload, activity, input: input.data, implementation };
  }

  /** Full pipeline: authorize, run, sign. */
  async process(body: unknown, signal: AbortSignal): Promise<SignedResult> {
    const { payload, input, implementation } = this.authorize(body);
    let result: ActivityOutcome;
    try {
      result = await implementation(input, {
        executionId: payload.executionId,
        stepId: payload.stepId,
        attempt: payload.attempt,
        signal,
      });
    } catch {
      // Never leak internal error details; the control plane only needs the category.
      result = {
        outcome: 'failed',
        failure: { category: 'PERMANENT', message: 'The activity failed unexpectedly', retryable: false },
        logs: [],
      };
    }
    return this.signResult(payload, result);
  }

  signResult(job: JobPayload, result: ActivityOutcome): SignedResult {
    let output = result.output;
    if (output !== undefined && Buffer.byteLength(canonicalJson(output), 'utf8') > MAX_RESULT_OUTPUT_BYTES) {
      output = undefined;
      result = {
        outcome: 'failed',
        failure: { category: 'PERMANENT', message: 'Activity output exceeded the size limit', retryable: false },
        logs: result.logs,
      };
    }
    const payload: ResultPayload = {
      protocolVersion: DISPATCH_PROTOCOL_VERSION,
      jobId: job.jobId,
      executionId: job.executionId,
      stepId: job.stepId,
      attempt: job.attempt,
      jobHash: jobHash(job),
      outcome: result.outcome,
      ...(output !== undefined ? { output } : {}),
      ...(result.outcome === 'failed' ? { failure: result.failure } : {}),
      logs: result.logs.slice(0, 50).map((l) => ({ level: l.level, message: l.message.slice(0, 1000) })),
      completedAt: this.now(),
    };
    const signature = sign(null, Buffer.from(canonicalJson(payload), 'utf8'), this.options.workerRuntimePrivateKey).toString('base64');
    return { payload, signature };
  }

  get replayCacheSize(): number {
    return this.seenJobs.size;
  }

  private pruneReplayCache(now: number): void {
    for (const [jobId, until] of this.seenJobs) {
      if (until < now) this.seenJobs.delete(jobId);
    }
  }
}

/** SHA-256 hex of canonicalJson(job payload) (ADR-021 §4.4). */
export function jobHash(payload: JobPayload): string {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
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

function isKeyList(value: KeyObject | readonly KeyObject[]): value is readonly KeyObject[] {
  return Array.isArray(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
