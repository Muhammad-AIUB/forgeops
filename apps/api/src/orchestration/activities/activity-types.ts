import type { ApprovalStatus, FailureCategory, WorkflowStep } from '@forgeops/contracts';

/**
 * Shapes exchanged between the interpreter workflow and the control-plane activities.
 * Type-only for the workflow (it imports this file with `import type`). Everything here ends up in
 * Temporal history, so it must stay secret-free (ADR-004 F5, ADR-011).
 */

export interface StepRef {
  id: string;
  activityType: string;
  activityVersion: number;
}

/** Per-step Temporal options derived from the Activity Registry (timeouts and retry policy). */
export interface StepDispatchPlan {
  stepId: string;
  /** Registry timeout + margin (ADR-021 §4.8). */
  startToCloseTimeoutMs: number;
  heartbeatTimeoutMs: number;
  retry: {
    maximumAttempts: number;
    initialIntervalMs: number;
    backoffCoefficient: number;
    maximumIntervalMs: number;
  };
}

export interface RequestApprovalInput {
  executionId: string;
  workflowId: string;
  workflowName: string;
  versionNumber: number;
  step: WorkflowStep;
  /** ISO timestamp computed from workflow time (deterministic). */
  expiresAt: string;
}

export interface DispatchStepInput {
  executionId: string;
  stepId: string;
  /** Interpreter-level logical attempt (ADR-001 F6). Temporal retries reuse it. */
  attempt: number;
  activityType: string;
  activityVersion: number;
  inputs: Record<string, unknown>;
  /**
   * Temporal maximumAttempts for this activity (the plan's retry policy). Tries up to this number are used only
   * by "Worker Runtime not ready" failures; a failed outcome or a failure that may have run the activity becomes
   * final at the Registry's own `maximumAttempts`, which is never above this (C-1).
   */
  maximumAttempts: number;
}

export interface DispatchStepResult {
  outcome: 'succeeded';
  duplicate: 'identical' | 'conflicting' | null;
}

export interface ControlActivities {
  prepareExecution(input: { executionId: string; steps: StepRef[] }): Promise<StepDispatchPlan[]>;
  markRunning(executionId: string): Promise<void>;
  markStepRunning(executionId: string, stepId: string, attempt: number): Promise<void>;
  requestApproval(input: RequestApprovalInput): Promise<{ approvalId: string }>;
  /** Reads the committed decision from Approvals; a signal alone never releases a gated step. */
  verifyApprovalDecision(input: { executionId: string; stepId: string; approvalId: string }): Promise<VerifiedApprovalDecision>;
  resumeAfterApproval(executionId: string, stepId: string): Promise<void>;
  /**
   * Expires a still-PENDING approval and returns its final status. APPROVED / REJECTED means a human decision
   * committed before the timeout (its signal may be late or lost); the interpreter then follows that decision.
   * Histories recorded before this change hold no result (undefined).
   */
  expireApproval(approvalId: string): Promise<ApprovalExpiryResult>;
  completeExecution(executionId: string): Promise<void>;
  failExecution(executionId: string, failure: { category: FailureCategory; reason: string; stepId?: string }): Promise<void>;
  markTimedOut(executionId: string, failure: { reason: string; stepId?: string }): Promise<void>;
  markCancelled(executionId: string): Promise<void>;
  cancelPendingApprovals(executionId: string): Promise<void>;
}

export type VerifiedApprovalDecision = 'APPROVED' | 'REJECTED' | 'UNVERIFIED';

export interface ApprovalExpiryResult {
  status: ApprovalStatus;
}

export interface DispatchActivities {
  dispatchStep(input: DispatchStepInput): Promise<DispatchStepResult>;
}

export type InterpreterActivities = ControlActivities & DispatchActivities;

export interface InterpreterResult {
  status: 'COMPLETED' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED';
  stepId?: string;
}
