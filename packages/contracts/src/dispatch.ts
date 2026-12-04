import { z } from 'zod';
import type { FailureCategory } from './execution';

/**
 * Control Plane Worker ⇄ Worker Runtime dispatch envelopes (ADR-021 §4).
 * The protocol details are a recommended design, not yet approved. The values below are
 * PROVISIONAL local-development defaults approved by the owner on 2026-11-30
 * (IMPLEMENTATION_PLAN.md §9): Ed25519 signatures in both directions, 60 s job validity,
 * in-memory replay cache, 256 KB payload limits.
 */
export const DISPATCH_PROTOCOL_VERSION = 1;
export const JOB_TTL_SECONDS = 60;
export const MAX_JOB_INPUT_BYTES = 256 * 1024;
export const MAX_RESULT_OUTPUT_BYTES = 256 * 1024;
export const WORKER_RUNTIME_AUDIENCE = 'forgeops-worker-runtime';

/** Failure categories a Worker Runtime result may carry (subset of FAILURE_CATEGORIES). */
export const RUNTIME_FAILURE_CATEGORIES = ['TRANSIENT', 'PERMANENT', 'TIMEOUT', 'CANCELLED'] as const satisfies readonly FailureCategory[];

export const jobPayloadSchema = z
  .object({
    protocolVersion: z.literal(DISPATCH_PROTOCOL_VERSION),
    jobId: z.string().uuid(),
    executionId: z.string().uuid(),
    stepId: z.string().min(1).max(63),
    attempt: z.number().int().positive(),
    activityType: z.string().min(1).max(100),
    activityVersion: z.number().int().positive(),
    registryVersion: z.string().min(1).max(50),
    input: z.record(z.string(), z.unknown()),
    issuedAt: z.number().int(),
    expiresAt: z.number().int(),
    audience: z.literal(WORKER_RUNTIME_AUDIENCE),
  })
  .strict();
export type JobPayload = z.infer<typeof jobPayloadSchema>;

export const signedJobSchema = z
  .object({
    payload: jobPayloadSchema,
    /** base64 Ed25519 signature over canonicalJson(payload) by the Control Plane key. */
    signature: z.string().min(1).max(200),
  })
  .strict();
export type SignedJob = z.infer<typeof signedJobSchema>;

export const resultPayloadSchema = z
  .object({
    protocolVersion: z.literal(DISPATCH_PROTOCOL_VERSION),
    jobId: z.string().uuid(),
    executionId: z.string().uuid(),
    stepId: z.string().min(1).max(63),
    attempt: z.number().int().positive(),
    /** SHA-256 hex of canonicalJson(job payload) as received (ADR-021 §4.4). */
    jobHash: z.string().regex(/^[a-f0-9]{64}$/),
    outcome: z.enum(['succeeded', 'failed']),
    output: z.unknown().optional(),
    failure: z
      .object({
        // The untrusted runtime may only report activity-level categories; control-plane categories
        // (approval outcomes, INVALID_RESULT, INFRASTRUCTURE) are decided by the control plane (security review).
        category: z.enum(RUNTIME_FAILURE_CATEGORIES),
        message: z.string().max(1000),
        retryable: z.boolean(),
      })
      .strict()
      .optional(),
    logs: z
      .array(z.object({ level: z.enum(['info', 'warn', 'error']), message: z.string().max(1000) }).strict())
      .max(50)
      .default([]),
    completedAt: z.number().int(),
  })
  .strict();
export type ResultPayload = z.infer<typeof resultPayloadSchema>;

export const signedResultSchema = z
  .object({
    payload: resultPayloadSchema,
    /** base64 Ed25519 signature over canonicalJson(payload) by the Worker Runtime key. */
    signature: z.string().min(1).max(200),
  })
  .strict();
export type SignedResult = z.infer<typeof signedResultSchema>;

/**
 * Deterministic JSON (sorted object keys) so both sides sign and hash identical bytes.
 *
 * Every own enumerable key is kept, including `__proto__`: `JSON.parse` creates `__proto__` as an ordinary
 * own property, and a plain assignment (`out[key] = v`) would instead set the prototype and silently drop
 * the key from the canonical form. The signature would then not cover that key, so a tampered envelope
 * could carry unsigned content (ADR-021 security assessment F-01). `Object.fromEntries` defines own data
 * properties, so the canonical form covers every key that `JSON.stringify` of the received value would.
 *
 * Only JSON data is accepted: plain objects, arrays, strings, numbers, booleans and null. A class instance
 * (Date, Map, Buffer, ...) throws, because its canonical form (`{}` for a Map) would differ from what
 * `JSON.stringify` sends, so a signer could sign something other than what it transmits (security re-review).
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) throw new TypeError('canonicalJson accepts JSON data only (plain objects and arrays)');
    const record = value as Record<string, unknown>;
    const entries: [string, unknown][] = [];
    for (const key of Object.keys(record).sort()) {
      const v = record[key];
      if (v !== undefined) entries.push([key, sortKeys(v)]);
    }
    return Object.fromEntries(entries);
  }
  return value;
}

/** Fields the control plane treats as control data; never accepted inside activity output (ADR-021 §4.5 step 5). */
export const FORBIDDEN_OUTPUT_KEYS = ['status', 'approval', 'approved', 'nextStep', 'executionStatus'] as const;
