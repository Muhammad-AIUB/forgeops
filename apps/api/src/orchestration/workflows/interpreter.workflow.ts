/**
 * Generic execution interpreter (ADR-004), run by the trusted Control Plane Worker (ADR-021).
 *
 * DETERMINISM WARNING (ADR-004 consequence): this code is replayed from Temporal history. Any change to
 * the order or kind of activities, timers, conditions or signals it issues breaks in-flight executions
 * on replay. Change it only with Temporal versioning (`patched()`), and never add I/O, randomness,
 * real clocks or non-deterministic imports here. Workflow time (`Date.now()`) is deterministic inside the
 * sandbox.
 *
 * Bundle rules: import only `@temporalio/workflow`, types, and dependency-free constant files. Do not
 * import `@forgeops/contracts` at runtime (it pulls zod and the Registry); the Registry-derived timeouts
 * come from the `prepareExecution` activity and are recorded in history.
 */
import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  TimeoutFailure,
  condition,
  defineSignal,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
} from '@temporalio/workflow';
import type { ExecutionSnapshot, FailureCategory } from '@forgeops/contracts';
// Dependency-free constants file (no imports) — safe for the workflow bundle.
import { APPROVAL_DECISION_SIGNAL } from '@forgeops/contracts/dist/execution';
import type { ApprovalDecisionSignal } from '../../modules/execution/temporal/temporal-gateway';
import type { ControlActivities, DispatchActivities, InterpreterResult, StepDispatchPlan } from '../activities/activity-types';
import { DISPATCH_FAILURE, EXECUTION_CANCELLING, NON_RETRYABLE_DISPATCH_FAILURES, STATE_REJECTED } from '../failure-types';

export const approvalDecisionSignal = defineSignal<[ApprovalDecisionSignal]>(APPROVAL_DECISION_SIGNAL);

/** Logical attempt of every step in the MVP: steps are not re-run by the interpreter (ADR-001 F6). */
const FIRST_LOGICAL_ATTEMPT = 1;

/** State-recording activities: short, retried on infrastructure errors, never on rejected transitions. */
const control = proxyActivities<ControlActivities>({
  startToCloseTimeout: '30 seconds',
  retry: {
    initialInterval: '1 second',
    backoffCoefficient: 2,
    maximumInterval: '30 seconds',
    maximumAttempts: 10,
    nonRetryableErrorTypes: [STATE_REJECTED],
  },
});

function dispatcher(plan: StepDispatchPlan): DispatchActivities {
  return proxyActivities<DispatchActivities>({
    startToCloseTimeout: plan.startToCloseTimeoutMs,
    heartbeatTimeout: plan.heartbeatTimeoutMs,
    retry: {
      maximumAttempts: plan.retry.maximumAttempts,
      initialInterval: plan.retry.initialIntervalMs,
      backoffCoefficient: plan.retry.backoffCoefficient,
      maximumInterval: plan.retry.maximumIntervalMs,
      nonRetryableErrorTypes: NON_RETRYABLE_DISPATCH_FAILURES,
    },
  });
}

export async function executionInterpreter(snapshot: ExecutionSnapshot): Promise<InterpreterResult> {
  const { executionId } = snapshot;
  /** Latest decision per stepId; matched against the approvalId we created for that step. */
  const decisions = new Map<string, ApprovalDecisionSignal>();
  setHandler(approvalDecisionSignal, (signal) => {
    decisions.set(signal.stepId, signal);
  });

  try {
    const plans = await control.prepareExecution({
      executionId,
      steps: snapshot.steps.map((s) => ({ id: s.id, activityType: s.activityType, activityVersion: s.activityVersion })),
    });
    await control.markRunning(executionId);

    for (const step of snapshot.steps) {
      if (step.approvalRequired) {
        const expiresAt = new Date(Date.now() + snapshot.approvalTimeoutSeconds * 1000).toISOString();
        const { approvalId } = await control.requestApproval({
          executionId,
          workflowId: snapshot.workflowId,
          workflowName: snapshot.workflowName,
          versionNumber: snapshot.versionNumber,
          step: {
            id: step.id,
            name: step.name,
            activityType: step.activityType,
            activityVersion: step.activityVersion,
            inputs: step.inputs,
            ...(step.requiresApproval !== undefined ? { requiresApproval: step.requiresApproval } : {}),
          },
          expiresAt,
        });

        const decided = await condition(
          () => decisions.get(step.id)?.approvalId === approvalId,
          snapshot.approvalTimeoutSeconds * 1000,
        );
        let decision: 'APPROVED' | 'REJECTED' | 'UNVERIFIED';
        if (decided) {
          decision = decisions.get(step.id)!.decision;
        } else {
          const expiry = await control.expireApproval(approvalId);
          // Security review L4: the Approvals record settles a race between the timeout and a human decision.
          // A decision that committed before the expiry wins even if its signal is late or was lost; it is
          // then verified like a signalled one. Histories recorded before this patch keep the old path.
          const committedStatus = expiry?.status;
          if (
            !patched('approval-timeout-honours-committed-decision') ||
            (committedStatus !== 'APPROVED' && committedStatus !== 'REJECTED')
          ) {
            await control.markTimedOut(executionId, { reason: 'Approval timed out', stepId: step.id });
            return { status: 'TIMED_OUT', stepId: step.id };
          }
          decision = committedStatus;
        }
        // Security review M3: the committed Approvals record is authoritative, not the signal itself.
        // A forged signal, or one delivered before the decision committed, cannot release the step.
        if (patched('verify-approval-decision')) {
          try {
            decision = await control.verifyApprovalDecision({ executionId, stepId: step.id, approvalId });
          } catch (err) {
            if (isCancellation(err)) throw err;
            decision = 'UNVERIFIED';
          }
        }
        if (decision === 'UNVERIFIED') {
          await control.failExecution(executionId, {
            category: 'PERMANENT',
            reason: 'The approval decision could not be verified',
            stepId: step.id,
          });
          return { status: 'FAILED', stepId: step.id };
        }
        if (decision === 'REJECTED') {
          await control.failExecution(executionId, {
            category: 'APPROVAL_REJECTED',
            reason: 'Approval was rejected',
            stepId: step.id,
          });
          return { status: 'FAILED', stepId: step.id };
        }
        await control.resumeAfterApproval(executionId, step.id);
      }

      const plan = plans.find((p) => p.stepId === step.id);
      if (!plan) {
        await control.failExecution(executionId, { category: 'PERMANENT', reason: 'Step has no dispatch plan', stepId: step.id });
        return { status: 'FAILED', stepId: step.id };
      }

      await control.markStepRunning(executionId, step.id, FIRST_LOGICAL_ATTEMPT);
      try {
        await dispatcher(plan).dispatchStep({
          executionId,
          stepId: step.id,
          attempt: FIRST_LOGICAL_ATTEMPT,
          activityType: step.activityType,
          activityVersion: step.activityVersion,
          inputs: step.inputs,
          maximumAttempts: plan.retry.maximumAttempts,
        });
      } catch (err) {
        if (isCancellation(err) || isExecutionCancelling(err)) throw err;
        const failure = classifyDispatchFailure(err);
        await control.failExecution(executionId, { ...failure, stepId: step.id });
        return { status: 'FAILED', stepId: step.id };
      }
    }

    await control.completeExecution(executionId);
    return { status: 'COMPLETED' };
  } catch (err) {
    if (isCancellation(err)) {
      // Cleanup must run even though the workflow scope is cancelled.
      await CancellationScope.nonCancellable(() => cancelCleanup(executionId));
      throw err;
    }
    if (isExecutionCancelling(err)) {
      // Execution observed CANCELLING (cancel requested, Temporal cancel not yet delivered): finish as
      // CANCELLED. A later Temporal cancel request for the closed workflow is harmless.
      await CancellationScope.nonCancellable(() => cancelCleanup(executionId));
      return { status: 'CANCELLED' };
    }
    throw err;
  }
}

async function cancelCleanup(executionId: string): Promise<void> {
  await control.cancelPendingApprovals(executionId); // idempotent; the API may already have done it
  await control.markCancelled(executionId); // valid only from CANCELLING (set by the API's cancel)
}

/** A state activity reported that the execution is already CANCELLING. */
function isExecutionCancelling(err: unknown): boolean {
  return err instanceof ActivityFailure && err.cause instanceof ApplicationFailure && err.cause.type === EXECUTION_CANCELLING;
}

/** Maps a dispatch activity failure to a FailureCategory and a non-sensitive reason. */
function classifyDispatchFailure(err: unknown): { category: FailureCategory; reason: string } {
  const cause = err instanceof ActivityFailure ? err.cause : err;
  if (cause instanceof TimeoutFailure) {
    return { category: 'TIMEOUT', reason: 'The step timed out' };
  }
  if (cause instanceof ApplicationFailure) {
    const known: readonly string[] = Object.values(DISPATCH_FAILURE);
    const category = (cause.type && known.includes(cause.type) ? cause.type : 'INFRASTRUCTURE') as FailureCategory;
    return { category, reason: truncate(cause.message || 'The step failed') };
  }
  return { category: 'INFRASTRUCTURE', reason: 'The step failed' };
}

function truncate(message: string): string {
  return message.length > 500 ? `${message.slice(0, 500)}…` : message;
}
