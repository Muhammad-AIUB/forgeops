import { Injectable } from '@nestjs/common';
import type { RiskLevel } from '@forgeops/contracts';

export interface CreateApprovalRequestInput {
  executionId: string;
  workflowId: string;
  workflowName: string;
  versionNumber: number;
  stepId: string;
  stepName: string;
  activityType: string;
  risk: RiskLevel;
  simulated: boolean;
  stepInputs: Record<string, unknown>;
  /** The execution's triggering user; may never approve (ADR-009). */
  requestedBy: string;
  expiresAt: Date;
}

const notImplemented = (): Promise<never> => Promise.reject(new Error('not implemented'));

/**
 * Approvals module public interface (ADR-007). Records decisions and calls Execution's public interface;
 * it never signals Temporal itself. PLACEHOLDER signatures: implemented by the Approvals module work.
 */
@Injectable()
export class ApprovalsService {
  /** Idempotent per executionId + stepId (safe under Temporal activity retries). */
  createApprovalRequest(_input: CreateApprovalRequestInput): Promise<{ approvalId: string }> {
    return notImplemented();
  }
  /** Marks a still-pending request EXPIRED (approval timeout, ADR-007 F3). Idempotent. */
  expireApproval(_approvalId: string): Promise<void> {
    return notImplemented();
  }
  /** Marks pending requests CANCELLED when their execution is cancelled. Idempotent. */
  cancelPendingForExecution(_executionId: string): Promise<void> {
    return notImplemented();
  }
}
