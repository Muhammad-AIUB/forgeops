import type { SignalAttentionReason, SignalDeliveryError } from '@forgeops/contracts';
import { AppError } from '../../common/errors/app-error';

/**
 * Approval signal delivery policy (L4.3): error classification, attention rules and the backoff schedule.
 * Pure functions, so the rules the API reports and the rules the redelivery scan applies cannot drift apart.
 */

/** Errors that retrying alone cannot fix: the execution or its Temporal workflow is gone. */
export const UNRECOVERABLE_SIGNAL_ERRORS: readonly SignalDeliveryError[] = ['WORKFLOW_UNAVAILABLE', 'EXECUTION_NOT_FOUND'];

/**
 * Maps a failed delivery to a stable code. Only AppError codes are inspected; messages, Temporal error text
 * and addresses are never kept. `EXECUTION_NOT_ACTIVE` is what the Temporal adapter reports when the
 * workflow does not exist or is already closed (WorkflowNotFoundError).
 */
export function classifySignalError(err: unknown): SignalDeliveryError {
  if (err instanceof AppError) {
    switch (err.code) {
      case 'TEMPORAL_UNAVAILABLE':
        return 'TEMPORAL_UNAVAILABLE';
      case 'EXECUTION_NOT_ACTIVE':
        return 'WORKFLOW_UNAVAILABLE';
      case 'EXECUTION_NOT_FOUND':
        return 'EXECUTION_NOT_FOUND';
    }
  }
  return 'UNKNOWN';
}

export function isUnrecoverableSignalError(error: SignalDeliveryError | null): boolean {
  return error !== null && UNRECOVERABLE_SIGNAL_ERRORS.includes(error);
}

export interface SignalAttentionPolicy {
  /** Undelivered longer than this after the decision → `stuck`. */
  stuckAfterMs: number;
  /** At least this many claimed attempts → `repeated_failures`. */
  attentionAttempts: number;
}

export interface UndeliveredSignalState {
  decidedAt: Date;
  attempts: number;
  lastError: SignalDeliveryError | null;
}

/**
 * Why an undelivered decision needs an operator. Empty while it is retrying normally: a decision inside its
 * backoff schedule, younger than the stuck threshold and below the attempt threshold, is not flagged.
 */
export function signalAttentionReasons(row: UndeliveredSignalState, policy: SignalAttentionPolicy, now: Date): SignalAttentionReason[] {
  const reasons: SignalAttentionReason[] = [];
  if (now.getTime() - row.decidedAt.getTime() >= policy.stuckAfterMs) reasons.push('stuck');
  if (row.attempts >= policy.attentionAttempts) reasons.push('repeated_failures');
  if (isUnrecoverableSignalError(row.lastError)) reasons.push('workflow_unavailable');
  return reasons;
}

export interface BackoffOptions {
  minAgeMs: number;
  retryAfterMs: number;
  maxRetryDelayMs: number;
}

/** Delay before the next attempt after `attempts` claimed attempts (same formula as the redelivery scan's SQL). */
export function backoffDelayMs(attempts: number, retryAfterMs: number, maxRetryDelayMs: number): number {
  const exponent = Math.max(Math.min(attempts, 20) - 1, 0);
  return Math.min(retryAfterMs * 2 ** exponent, maxRetryDelayMs);
}

/** Earliest time the redelivery scan considers the row due again. */
export function nextSignalAttemptAt(
  row: { decidedAt: Date; attempts: number; lastAttemptAt: Date | null },
  options: BackoffOptions,
): Date {
  if (row.lastAttemptAt === null) return new Date(row.decidedAt.getTime() + options.minAgeMs);
  return new Date(row.lastAttemptAt.getTime() + backoffDelayMs(row.attempts, options.retryAfterMs, options.maxRetryDelayMs));
}
