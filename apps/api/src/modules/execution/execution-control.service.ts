import { Injectable } from '@nestjs/common';
import type { FailureCategory, LogLevel } from '@forgeops/contracts';

export interface StepResultInput {
  executionId: string;
  stepId: string;
  /** Interpreter-level logical attempt (ADR-001 F6). */
  attempt: number;
  outcome: 'succeeded' | 'failed';
  output?: unknown;
  failure?: { category: FailureCategory; message: string };
  logs?: Array<{ level: LogLevel; message: string }>;
}

export interface StepResultOutcome {
  applied: boolean;
  /** Set when a result for the same executionId + stepId + attempt already existed (ADR-021 §4.6). */
  duplicate: 'identical' | 'conflicting' | null;
}

const notImplemented = (): Promise<never> => Promise.reject(new Error('not implemented'));

/**
 * Execution module public interface used by the Control Plane Worker activities (ADR-021).
 * The Execution module is the only writer of execution state. Every method is idempotent and rejects
 * invalid state transitions (EXECUTION_STATE_MACHINE.md §7).
 * PLACEHOLDER signatures: implemented by the Execution module work.
 */
@Injectable()
export class ExecutionControlService {
  markRunning(_executionId: string): Promise<void> {
    return notImplemented();
  }
  markStepRunning(_executionId: string, _stepId: string, _attempt: number): Promise<void> {
    return notImplemented();
  }
  markWaitingForApproval(_executionId: string, _stepId: string, _approvalId: string): Promise<void> {
    return notImplemented();
  }
  resumeAfterApproval(_executionId: string, _stepId: string): Promise<void> {
    return notImplemented();
  }
  recordStepResult(_input: StepResultInput): Promise<StepResultOutcome> {
    return notImplemented();
  }
  completeExecution(_executionId: string): Promise<void> {
    return notImplemented();
  }
  failExecution(_executionId: string, _failure: { category: FailureCategory; reason: string; stepId?: string }): Promise<void> {
    return notImplemented();
  }
  markCancelled(_executionId: string): Promise<void> {
    return notImplemented();
  }
  markTimedOut(_executionId: string, _failure: { reason: string; stepId?: string }): Promise<void> {
    return notImplemented();
  }
  appendLog(_executionId: string, _stepId: string | null, _level: LogLevel, _message: string): Promise<void> {
    return notImplemented();
  }
}
