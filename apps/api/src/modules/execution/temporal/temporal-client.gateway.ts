import { Injectable } from '@nestjs/common';
import type { ComponentHealthDto, ExecutionSnapshot } from '@forgeops/contracts';
import { AppError } from '../../../common/errors/app-error';
import { TemporalGateway, type ApprovalDecisionSignal } from './temporal-gateway';

const unavailable = (): AppError => AppError.unavailable('TEMPORAL_UNAVAILABLE', 'The orchestration engine is not available.');

/**
 * Temporal client implementation. PLACEHOLDER: replaced by the orchestration implementation.
 * Until then every call reports Temporal as unavailable (an honest 503, never a fake success).
 */
@Injectable()
export class TemporalClientGateway extends TemporalGateway {
  readonly enabled = false;

  startExecution(_snapshot: ExecutionSnapshot): Promise<{ temporalWorkflowId: string }> {
    return Promise.reject(unavailable());
  }
  signalApprovalDecision(_executionId: string, _signal: ApprovalDecisionSignal): Promise<void> {
    return Promise.reject(unavailable());
  }
  cancelExecution(_executionId: string): Promise<void> {
    return Promise.reject(unavailable());
  }
  checkHealth(): Promise<ComponentHealthDto[]> {
    const checkedAt = new Date().toISOString();
    return Promise.resolve([
      { name: 'temporal', status: 'unknown', detail: 'Temporal client not configured', latencyMs: null, checkedAt },
      { name: 'control-plane-worker', status: 'unknown', detail: 'Temporal client not configured', latencyMs: null, checkedAt },
    ]);
  }
}
