import { randomUUID } from 'node:crypto';
import { ApplicationFailure } from '@temporalio/activity';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../../common/errors/app-error';
import type { ApprovalsService } from '../../modules/approvals/approvals.service';
import type { AuditService } from '../../modules/audit/audit.service';
import type { ExecutionControlService } from '../../modules/execution/execution-control.service';
import type { ExecutionService } from '../../modules/execution/execution.service';
import type { DispatchKeyStore } from '../dispatch/dispatch-keys';
import type { WorkerRuntimeClient } from '../dispatch/worker-runtime.client';
import {
  ControlPlaneActivities,
  DISPATCH_TIMEOUT_MARGIN_MS,
  MAX_DISPATCH_TRIES,
  RUNTIME_NOT_READY_WINDOW_MS,
  dispatchPlanFor,
  triesCovering,
} from './control-plane.activities';

function build(overrides: { execution?: object; approvals?: object; executions?: object } = {}) {
  const execution = { markWaitingForApproval: vi.fn().mockResolvedValue(undefined), markRunning: vi.fn(), ...overrides.execution };
  const approvals = { createApprovalRequest: vi.fn().mockResolvedValue({ approvalId: 'appr-1' }), ...overrides.approvals };
  const executions = { getApprovalStepContext: vi.fn().mockResolvedValue({ triggeredBy: 'user-1' }), ...overrides.executions };
  const activities = new ControlPlaneActivities(
    execution as unknown as ExecutionControlService,
    approvals as unknown as ApprovalsService,
    {} as AuditService,
    {} as DispatchKeyStore,
    {} as WorkerRuntimeClient,
    executions as unknown as ExecutionService,
  );
  return { activities, execution, approvals, executions };
}

describe('ControlPlaneActivities (control activities)', () => {
  it('prepareExecution derives timeouts and retry policy from the Registry', async () => {
    const { activities } = build();
    const [plan] = await activities.prepareExecution({
      executionId: randomUUID(),
      steps: [{ id: 'deploy', activityType: 'release.simulated-deploy', activityVersion: 1 }],
    });
    expect(plan).toEqual({
      stepId: 'deploy',
      startToCloseTimeoutMs: 60_000 + DISPATCH_TIMEOUT_MARGIN_MS,
      heartbeatTimeoutMs: 30_000,
      // Registry: 2 attempts, 2 s × 2 up to 30 s. Temporal gets 6 tries (waits 2+4+8+16+30 = 60 s) so a Worker
      // Runtime restart is survived; only "not ready" failures may use tries 3–6 (C-1).
      retry: { maximumAttempts: 6, initialIntervalMs: 2_000, backoffCoefficient: 2, maximumIntervalMs: 30_000 },
    });
  });

  describe('dispatch retry plan (C-1)', () => {
    const backoff = { initialIntervalMs: 2_000, backoffCoefficient: 2, maximumIntervalMs: 30_000 };

    it('gives Temporal enough tries for the backoff to cover the not-ready window', () => {
      expect(RUNTIME_NOT_READY_WINDOW_MS).toBe(60_000);
      expect(triesCovering(backoff, 60_000)).toBe(6); // 2+4+8+16+30 = 60 s of waiting
      expect(triesCovering(backoff, 14_000)).toBe(4); // 2+4+8 = 14 s
      expect(triesCovering(backoff, 0)).toBe(1);
    });

    it('is bounded: never more than MAX_DISPATCH_TRIES, and never fewer than the Registry asks for', () => {
      expect(triesCovering({ initialIntervalMs: 1_000, backoffCoefficient: 1, maximumIntervalMs: 1_000 }, 60_000)).toBe(MAX_DISPATCH_TRIES);
      expect(triesCovering({ initialIntervalMs: 0, backoffCoefficient: 2, maximumIntervalMs: 0 }, 60_000)).toBe(MAX_DISPATCH_TRIES);
      const registryWantsMore = { timeoutSeconds: 30, retry: { maximumAttempts: 12, initialIntervalSeconds: 2, backoffCoefficient: 2, maximumIntervalSeconds: 30 } };
      expect(dispatchPlanFor('s', registryWantsMore).retry.maximumAttempts).toBe(12);
      const registryOnce = { timeoutSeconds: 30, retry: { maximumAttempts: 1, initialIntervalSeconds: 2, backoffCoefficient: 2, maximumIntervalSeconds: 30 } };
      expect(dispatchPlanFor('s', registryOnce, 0).retry.maximumAttempts).toBe(1);
    });

    it('keeps the Registry backoff unchanged', () => {
      const plan = dispatchPlanFor('s', { timeoutSeconds: 30, retry: { maximumAttempts: 3, initialIntervalSeconds: 2, backoffCoefficient: 2, maximumIntervalSeconds: 30 } });
      expect(plan.retry).toEqual({ maximumAttempts: 6, ...backoff });
    });
  });

  it('requestApproval creates the request with Registry risk and the triggering user, then sets WAITING_FOR_APPROVAL', async () => {
    const { activities, approvals, execution } = build();
    const executionId = randomUUID();
    const result = await activities.requestApproval({
      executionId,
      workflowId: randomUUID(),
      workflowName: 'Release',
      versionNumber: 3,
      step: { id: 'deploy', name: 'Deploy', activityType: 'release.simulated-deploy', activityVersion: 1, inputs: { environment: 'staging', version: 'v1' } },
      expiresAt: '2026-12-01T00:00:00.000Z',
    });
    expect(result).toEqual({ approvalId: 'appr-1' });
    expect(approvals.createApprovalRequest).toHaveBeenCalledWith(
      expect.objectContaining({ risk: 'high', simulated: true, requestedBy: 'user-1', stepId: 'deploy', expiresAt: new Date('2026-12-01T00:00:00.000Z') }),
    );
    expect(execution.markWaitingForApproval).toHaveBeenCalledWith(executionId, 'deploy', 'appr-1');
  });

  it('maps a rejected transition (AppError 4xx) to non-retryable STATE_REJECTED', async () => {
    const { activities } = build({
      execution: { markRunning: vi.fn().mockRejectedValue(AppError.conflict('INVALID_TRANSITION', 'no')) },
      executions: { getStatus: vi.fn().mockResolvedValue('RUNNING') },
    });
    const err = await activities.markRunning(randomUUID()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect(err).toMatchObject({ type: 'STATE_REJECTED', nonRetryable: true });
  });

  it('maps unexpected errors to a retryable failure without leaking details', async () => {
    const { activities } = build({ execution: { markRunning: vi.fn().mockRejectedValue(new Error('password=hunter2')) } });
    const err = await activities.markRunning(randomUUID()).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'INFRASTRUCTURE', nonRetryable: false });
    expect((err as Error).message).not.toContain('hunter2');
  });

  it('a 409 while the execution is CANCELLING becomes non-retryable EXECUTION_CANCELLING', async () => {
    const { activities } = build({
      execution: { markRunning: vi.fn().mockRejectedValue(AppError.conflict('INVALID_STATE_TRANSITION', 'no')) },
      executions: { getStatus: vi.fn().mockResolvedValue('CANCELLING') },
    });
    const err = await activities.markRunning(randomUUID()).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'EXECUTION_CANCELLING', nonRetryable: true });
  });
});
