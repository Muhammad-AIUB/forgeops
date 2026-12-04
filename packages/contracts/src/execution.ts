/**
 * Execution state machine (EXECUTION_STATE_MACHINE.md, ADR-007).
 * The Execution module is the only writer; it rejects transitions not listed here.
 */
export const EXECUTION_STATUSES = [
  'QUEUED',
  'RUNNING',
  'WAITING_FOR_APPROVAL',
  'COMPLETED',
  'FAILED',
  'CANCELLING',
  'CANCELLED',
  'TIMED_OUT',
] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

export const TERMINAL_EXECUTION_STATUSES: readonly ExecutionStatus[] = [
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
];

export const ACTIVE_EXECUTION_STATUSES: readonly ExecutionStatus[] = [
  'QUEUED',
  'RUNNING',
  'WAITING_FOR_APPROVAL',
  'CANCELLING',
];

const TRANSITIONS: Readonly<Record<ExecutionStatus, readonly ExecutionStatus[]>> = {
  QUEUED: ['RUNNING', 'CANCELLING', 'CANCELLED', 'FAILED'],
  RUNNING: ['WAITING_FOR_APPROVAL', 'COMPLETED', 'FAILED', 'CANCELLING', 'TIMED_OUT'],
  WAITING_FOR_APPROVAL: ['RUNNING', 'FAILED', 'CANCELLING', 'TIMED_OUT'],
  CANCELLING: ['CANCELLED', 'COMPLETED', 'FAILED', 'TIMED_OUT'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
  TIMED_OUT: [],
};

export function isTerminalExecutionStatus(status: ExecutionStatus): boolean {
  return TERMINAL_EXECUTION_STATUSES.includes(status);
}

export function canTransitionExecution(from: ExecutionStatus, to: ExecutionStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export const STEP_STATUSES = [
  'PENDING',
  'WAITING_FOR_APPROVAL',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'SKIPPED',
  'CANCELLED',
] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

/** Failure categories (FAILURE_HANDLING.md §1, ADR-021 §4.5). */
export const FAILURE_CATEGORIES = [
  'TRANSIENT',
  'PERMANENT',
  'INFRASTRUCTURE',
  'INVALID_RESULT',
  'TIMEOUT',
  'APPROVAL_REJECTED',
  'APPROVAL_TIMED_OUT',
  'CANCELLED',
  /**
   * The execution's Temporal workflow was terminated, failed outside the interpreter, or no longer exists,
   * so nothing can finish the execution; set only by orchestration reconciliation (ADR-023).
   */
  'ORCHESTRATION_WORKFLOW_UNAVAILABLE',
] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const LOG_LEVELS = ['info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Temporal identifiers. Hidden from API consumers (API_DESIGN.md §7). */
export const CONTROL_PLANE_TASK_QUEUE = 'forgeops-control-plane';
export const INTERPRETER_WORKFLOW_TYPE = 'executionInterpreter';
export const APPROVAL_DECISION_SIGNAL = 'approvalDecision';
export function temporalWorkflowIdFor(executionId: string): string {
  return `execution-${executionId}`;
}
