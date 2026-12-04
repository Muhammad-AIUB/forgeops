/**
 * ApplicationFailure `type` values thrown by control-plane activities and read by the interpreter.
 * They are FailureCategory names (packages/contracts execution.ts) so the interpreter can pass them to
 * `failExecution` unchanged. This file has NO imports: the interpreter workflow bundle imports it.
 */
export const DISPATCH_FAILURE = {
  /**
   * Worker Runtime not ready, unreachable, timed out, 5xx (ADR-021 §4.8). Retryable while tries remain; thrown
   * as non-retryable once the dispatch's limit for that kind of failure is reached (C-1).
   */
  INFRASTRUCTURE: 'INFRASTRUCTURE',
  /** Retryable: the activity reported a retryable failure and Temporal attempts remain. */
  TRANSIENT: 'TRANSIENT',
  /** Non-retryable: invalid step input, rejected job, activity reported a permanent failure. */
  PERMANENT: 'PERMANENT',
  /** Non-retryable: forged or malformed result (ADR-021 §4.7). Never recorded. */
  INVALID_RESULT: 'INVALID_RESULT',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
} as const;

/** Error types that Temporal must never retry for the dispatch activity. */
export const NON_RETRYABLE_DISPATCH_FAILURES: string[] = [DISPATCH_FAILURE.PERMANENT, DISPATCH_FAILURE.INVALID_RESULT];

/** Control activities (state recording) reject invalid transitions with this non-retryable type. */
export const STATE_REJECTED = 'STATE_REJECTED';

/**
 * A state activity was rejected because the execution is already CANCELLING (the API sets CANCELLING
 * before it asks Temporal to cancel, so the interpreter can observe it first). Non-retryable; the
 * interpreter answers it by finishing through cleanup + markCancelled.
 */
export const EXECUTION_CANCELLING = 'EXECUTION_CANCELLING';
