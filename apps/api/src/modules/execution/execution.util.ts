import { createHash } from 'node:crypto';

/** Log bounds (DATA_ARCHITECTURE.md §8): per entry and per execution. */
export const LOG_LIMITS = {
  maxMessageLength: 1000,
  /** Total stored entries per execution, including the single "limit reached" warning. */
  maxEntriesPerExecution: 2000,
} as const;

export const LOG_LIMIT_WARNING = `Log limit of ${LOG_LIMITS.maxEntriesPerExecution} entries reached; further log entries for this execution are dropped.`;

/** Max characters of a failure reason stored and returned. */
export const MAX_FAILURE_REASON_LENGTH = 2000;

export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,100}$/;

/** Cuts a log message to the per-entry bound, marking the cut. */
export function boundLogMessage(message: string): string {
  const text = String(message);
  if (text.length <= LOG_LIMITS.maxMessageLength) return text;
  return `${text.slice(0, LOG_LIMITS.maxMessageLength - 1)}…`;
}

export function boundReason(reason: string): string {
  return reason.length <= MAX_FAILURE_REASON_LENGTH ? reason : `${reason.slice(0, MAX_FAILURE_REASON_LENGTH - 1)}…`;
}

/**
 * Decides what to store for the n-th log entry (1-based count after reserving a slot).
 * Entries 1..max-1 are stored; entry `max` becomes the one warning; anything later is dropped.
 */
export function logSlotAction(slot: number): 'store' | 'warn' | 'drop' {
  if (slot < LOG_LIMITS.maxEntriesPerExecution) return 'store';
  if (slot === LOG_LIMITS.maxEntriesPerExecution) return 'warn';
  return 'drop';
}

/** JSON with object keys sorted recursively, so equal values always serialise identically. */
export function canonicalJson(value: unknown): string {
  const normalise = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalise);
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        const item = (v as Record<string, unknown>)[key];
        if (item !== undefined) out[key] = normalise(item);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(normalise(value) ?? null);
}

/** Hash that identifies a step result for duplicate classification (ADR-021 §4.6). Logs are excluded. */
export function stepResultHash(input: {
  outcome: 'succeeded' | 'failed';
  output?: unknown;
  failure?: { category: string; message: string } | undefined;
}): string {
  const payload = canonicalJson({ outcome: input.outcome, output: input.output ?? null, failure: input.failure ?? null });
  return createHash('sha256').update(payload).digest('hex');
}

export function durationMs(startedAt: Date | null, completedAt: Date | null): number | null {
  if (!startedAt || !completedAt) return null;
  return Math.max(0, completedAt.getTime() - startedAt.getTime());
}
