import type { ComponentHealthDto, ExecutionSnapshot, OrchestrationWorkflowState } from '@forgeops/contracts';

export interface ApprovalDecisionSignal {
  approvalId: string;
  stepId: string;
  decision: 'APPROVED' | 'REJECTED';
  decidedBy: string;
  reason: string | null;
}

/**
 * The Execution module's Temporal adapter (ADR-007 F1: only Execution talks to Temporal).
 * DI token; the concrete implementation is TemporalClientGateway. Tests may override it.
 * Temporal identifiers never leave the API (API_DESIGN.md §7).
 */
export abstract class TemporalGateway {
  /** False when TEMPORAL_ENABLED=false; callers must answer 503 TEMPORAL_UNAVAILABLE. */
  abstract readonly enabled: boolean;
  /** Starts the interpreter workflow with the immutable snapshot (ADR-004 F5). Idempotent per executionId. */
  abstract startExecution(snapshot: ExecutionSnapshot): Promise<{ temporalWorkflowId: string }>;
  abstract signalApprovalDecision(executionId: string, signal: ApprovalDecisionSignal): Promise<void>;
  /** Requests cancellation; the interpreter performs cleanup and reports CANCELLED. */
  abstract cancelExecution(executionId: string): Promise<void>;
  /**
   * Lifecycle of the execution's interpreter workflow (ADR-023). `not_found` only for Temporal's definite
   * "workflow not found"; connectivity and other failures throw 503 TEMPORAL_UNAVAILABLE (uncertain).
   */
  abstract describeWorkflow(executionId: string): Promise<OrchestrationWorkflowState>;
  /** Real checks: Temporal connectivity and Control Plane Worker pollers on the task queue. */
  abstract checkHealth(): Promise<ComponentHealthDto[]>;
}
