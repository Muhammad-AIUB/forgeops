import { Inject, Injectable, Logger } from '@nestjs/common';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import {
  REGISTRY_VERSION,
  findActivity,
  type ActivityDefinition,
  type FailureCategory,
  type JobPayload,
} from '@forgeops/contracts';
import { AppError } from '../../common/errors/app-error';
import { ApprovalsService } from '../../modules/approvals/approvals.service';
import { AuditService } from '../../modules/audit/audit.service';
import { ExecutionControlService } from '../../modules/execution/execution-control.service';
import { ExecutionService } from '../../modules/execution/execution.service';
import { DispatchKeyStore } from '../dispatch/dispatch-keys';
import { InvalidResultError, JobInputTooLargeError, buildJobPayload, signJob, verifyResult } from '../dispatch/job-envelope';
import { WorkerRuntimeClient, WorkerRuntimeTransportError } from '../dispatch/worker-runtime.client';
import { DISPATCH_FAILURE, EXECUTION_CANCELLING, STATE_REJECTED } from '../failure-types';
import type {
  ApprovalExpiryResult,
  DispatchStepInput,
  DispatchStepResult,
  InterpreterActivities,
  RequestApprovalInput,
  StepDispatchPlan,
  StepRef,
  VerifiedApprovalDecision,
} from './activity-types';

/** Margin added to the Registry timeout for the dispatch start-to-close timeout (ADR-021 §4.8). */
export const DISPATCH_TIMEOUT_MARGIN_MS = 30_000;
/** HTTP timeout margin: shorter than the activity margin so the activity fails cleanly first. */
export const HTTP_TIMEOUT_MARGIN_MS = 15_000;
export const HEARTBEAT_INTERVAL_MS = 5_000;
export const HEARTBEAT_TIMEOUT_MS = 30_000;

/**
 * How long a dispatch keeps retrying while the Worker Runtime is not ready (C-1). A normal restart makes it
 * unreachable for its start-up time plus the restart-fence listen delay (2 × 5 s clock skew), about 12 s;
 * 60 s leaves room for a slow start. The Temporal retry policy gets enough tries for its backoff to cover
 * this window; only "not ready" failures (the job was certainly not run) may use those extra tries.
 */
export const RUNTIME_NOT_READY_WINDOW_MS = 60_000;
/** Upper bound on the Temporal tries of one dispatch, whatever the Registry retry policy says. */
export const MAX_DISPATCH_TRIES = 10;

/** Worker Runtime rejection codes returned before the job is executed (restart fence, concurrency or replay-cache limit). */
const NOT_READY_CODES: ReadonlySet<string> = new Set(['JOB_PREDATES_RUNTIME', 'BUSY']);

/**
 * How a dispatch try that produced no verified result is handled (C-1):
 * - `not_ready`: the job certainly did not run (no connection, or refused before execution). Retried up to the
 *   plan's Temporal tries (`maxTries`).
 * - `may_have_run`: the job may have run (timeout, broken connection, 5xx). Retried only while the try number is
 *   below the Registry's `maximumAttempts` (`runLimit`), exactly as before C-1.
 * - `permanent`: a rejected job (bad signature, expired, not allowed, ...). Never retried.
 */
type DispatchFailureKind = 'not_ready' | 'may_have_run' | 'permanent';

interface ClassifiedDispatchFailure {
  kind: DispatchFailureKind;
  /** Short, non-sensitive description (fixed strings and sanitised codes only). */
  detail: string;
}

/** The parts of Temporal's activity Context that dispatchStep uses (injectable for unit tests). */
export interface DispatchContext {
  /** Temporal's retry counter for this activity (1-based). NOT the logical attempt (ADR-001 F6). */
  temporalAttempt: number;
  heartbeat(): void;
  cancellationSignal: AbortSignal;
}

function currentDispatchContext(): DispatchContext {
  const ctx = Context.current();
  return {
    temporalAttempt: ctx.info.attempt,
    heartbeat: () => ctx.heartbeat(),
    cancellationSignal: ctx.cancellationSignal,
  };
}

/**
 * Control-plane activities run by the trusted Control Plane Worker (ADR-021). They are thin wrappers over
 * the Execution and Approvals public interfaces; the Execution module stays the only writer of execution
 * state (ADR-001). No workflow-step logic runs here: step logic runs in the untrusted Worker Runtime.
 *
 * Error policy (everything thrown here lands in Temporal history, so messages are fixed and non-sensitive):
 * - AppError 4xx from a module (rejected transition, not found) → non-retryable STATE_REJECTED;
 * - any other error → retryable INFRASTRUCTURE with a generic message (details only in the local log).
 */
@Injectable()
export class ControlPlaneActivities {
  private readonly logger = new Logger('ControlPlaneActivities');

  constructor(
    @Inject(ExecutionControlService) private readonly execution: ExecutionControlService,
    @Inject(ApprovalsService) private readonly approvals: ApprovalsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(DispatchKeyStore) private readonly keys: DispatchKeyStore,
    @Inject(WorkerRuntimeClient) private readonly workerRuntime: WorkerRuntimeClient,
    @Inject(ExecutionService) private readonly executions: ExecutionService,
  ) {}

  /** Derives per-step Temporal options from the Registry. Its result is recorded in history (replay-safe). */
  prepareExecution(input: { executionId: string; steps: StepRef[] }): Promise<StepDispatchPlan[]> {
    return Promise.resolve(input.steps.map((s) => dispatchPlanFor(s.id, findActivity(s.activityType, s.activityVersion))));
  }

  markRunning(executionId: string): Promise<void> {
    return this.guard('markRunning', () => this.execution.markRunning(executionId), executionId);
  }

  markStepRunning(executionId: string, stepId: string, attempt: number): Promise<void> {
    return this.guard('markStepRunning', () => this.execution.markStepRunning(executionId, stepId, attempt), executionId);
  }

  /** Creates the approval request (idempotent per execution + step) and sets WAITING_FOR_APPROVAL. */
  requestApproval(input: RequestApprovalInput): Promise<{ approvalId: string }> {
    return this.guard('requestApproval', async () => {
      const activity = findActivity(input.step.activityType, input.step.activityVersion);
      if (!activity) throw AppError.unprocessable('UNKNOWN_ACTIVITY', 'Step activity is not in the Activity Registry');
      const requestedBy = await this.resolveRequester(input.executionId, input.step.id);
      const { approvalId } = await this.approvals.createApprovalRequest({
        executionId: input.executionId,
        workflowId: input.workflowId,
        workflowName: input.workflowName,
        versionNumber: input.versionNumber,
        stepId: input.step.id,
        stepName: input.step.name,
        activityType: activity.type,
        risk: activity.risk,
        simulated: activity.simulated,
        stepInputs: input.step.inputs,
        requestedBy,
        expiresAt: new Date(input.expiresAt),
      });
      await this.execution.markWaitingForApproval(input.executionId, input.step.id, approvalId);
      return { approvalId };
    }, input.executionId);
  }

  resumeAfterApproval(executionId: string, stepId: string): Promise<void> {
    return this.guard('resumeAfterApproval', () => this.execution.resumeAfterApproval(executionId, stepId), executionId);
  }

  /** Expires a PENDING approval; returns the final status (a decision that committed first wins, L4). */
  expireApproval(approvalId: string): Promise<ApprovalExpiryResult> {
    return this.guard('expireApproval', () => this.approvals.expireApproval(approvalId));
  }

  completeExecution(executionId: string): Promise<void> {
    return this.guard('completeExecution', () => this.execution.completeExecution(executionId), executionId);
  }

  failExecution(executionId: string, failure: { category: FailureCategory; reason: string; stepId?: string }): Promise<void> {
    return this.guard('failExecution', () => this.execution.failExecution(executionId, failure), executionId);
  }

  markTimedOut(executionId: string, failure: { reason: string; stepId?: string }): Promise<void> {
    return this.guard('markTimedOut', () => this.execution.markTimedOut(executionId, failure), executionId);
  }

  markCancelled(executionId: string): Promise<void> {
    return this.guard('markCancelled', () => this.execution.markCancelled(executionId));
  }

  cancelPendingApprovals(executionId: string): Promise<void> {
    return this.guard('cancelPendingApprovals', () => this.approvals.cancelPendingForExecution(executionId));
  }

  /**
   * Dispatches one step to the Worker Runtime and records the verified result (ADR-021 §2, §4).
   *
   * Logical attempt vs Temporal retries (ADR-001 F6): `input.attempt` is the interpreter's logical
   * attempt and is the idempotency key. Temporal retries of this activity reuse it, with a new jobId each.
   * Because Execution keeps the FIRST result recorded for a key, only the FINAL outcome of a logical
   * attempt may be recorded:
   * - succeeded → recorded, return;
   * - failed + retryable + try below the run limit → NOT recorded (a warning log line is appended); a
   *   retryable ApplicationFailure lets Temporal retry with a new jobId;
   * - failed + (non-retryable OR try at the run limit) → recorded as failed, then a non-retryable
   *   ApplicationFailure ends the step;
   * - invalid/forged result → never recorded, audit security event, non-retryable INVALID_RESULT;
   * - no verified result (transport error or rejected job) → nothing recorded; see `failDispatch`.
   *
   * Two limits (C-1). `input.maximumAttempts` is Temporal's maximum tries for this dispatch (the plan's retry
   * policy, `maxTries`). The Registry's `retry.maximumAttempts` (`runLimit`, never above `maxTries`) bounds the
   * tries that may have run the activity: a failed outcome or a "may have run" failure on a try at or beyond it
   * ends the step. Tries beyond `runLimit` are only reached through "not ready" failures, where the job
   * certainly did not run, so a Worker Runtime restart does not use up the step's retries. Plans recorded
   * before C-1 have `maxTries === runLimit` and behave as before.
   */
  async dispatchStep(input: DispatchStepInput, ctx: DispatchContext = currentDispatchContext()): Promise<DispatchStepResult> {
    const activity = findActivity(input.activityType, input.activityVersion);
    if (!activity || activity.availability.status !== 'available') {
      throw ApplicationFailure.nonRetryable('Step activity is not available in the Activity Registry', DISPATCH_FAILURE.PERMANENT);
    }
    const maxTries = input.maximumAttempts;
    const runLimit = Math.min(activity.retry.maximumAttempts, maxTries);
    const parsedInput = activity.inputSchema.safeParse(input.inputs);
    if (!parsedInput.success || !isRecord(parsedInput.data)) {
      throw ApplicationFailure.nonRetryable('Step input does not match the activity input schema', DISPATCH_FAILURE.PERMANENT);
    }

    let job: JobPayload;
    try {
      job = buildJobPayload({
        executionId: input.executionId,
        stepId: input.stepId,
        attempt: input.attempt,
        activityType: activity.type,
        activityVersion: activity.version,
        // The Control Plane's Registry version: both processes build from the same commit (provisional
        // answer to ADR-021 open point 4); the activity itself is pinned by activityVersion.
        registryVersion: REGISTRY_VERSION,
        input: parsedInput.data,
        now: Date.now(),
      });
    } catch (err) {
      if (err instanceof JobInputTooLargeError) throw ApplicationFailure.nonRetryable(err.message, DISPATCH_FAILURE.PERMANENT);
      throw err;
    }

    let keys;
    try {
      keys = this.keys.get();
    } catch {
      this.logger.error('Dispatch keys are not available; run "npm run keys:generate" for local development');
      throw ApplicationFailure.retryable('Dispatch keys are not available', DISPATCH_FAILURE.INFRASTRUCTURE);
    }

    const signed = signJob(job, keys.controlPlanePrivateKey);
    ctx.heartbeat();
    const heartbeat = setInterval(() => ctx.heartbeat(), HEARTBEAT_INTERVAL_MS);
    let response;
    try {
      response = await this.workerRuntime.postJob(signed, {
        timeoutMs: activity.timeoutSeconds * 1000 + HTTP_TIMEOUT_MARGIN_MS,
        signal: ctx.cancellationSignal,
      });
    } catch (err) {
      if (err instanceof WorkerRuntimeTransportError) {
        if (err.reason === 'too_large') return this.rejectResult(input, job, activity, new InvalidResultError('output_size'));
        if (err.reason === 'aborted') throw new CancelledFailure('Dispatch was cancelled');
        return this.failDispatch(input, ctx, { maxTries, runLimit }, classifyTransportError(err));
      }
      return this.failDispatch(input, ctx, { maxTries, runLimit }, { kind: 'may_have_run', detail: 'request failed' });
    } finally {
      clearInterval(heartbeat);
    }

    if (response.status !== 200) {
      return this.failDispatch(input, ctx, { maxTries, runLimit }, classifyRejectedJob(response.status, response.body));
    }

    let result;
    try {
      result = verifyResult(response.body, job, activity, keys.workerRuntimePublicKeys);
    } catch (err) {
      if (err instanceof InvalidResultError) return this.rejectResult(input, job, activity, err);
      throw err;
    }

    const logs = result.logs;
    if (result.outcome === 'succeeded') {
      const recorded = await this.record(() =>
        this.execution.recordStepResult({
          executionId: input.executionId,
          stepId: input.stepId,
          attempt: input.attempt,
          outcome: 'succeeded',
          output: result.output,
          logs,
        }), input.executionId);
      return { outcome: 'succeeded', duplicate: recorded.duplicate };
    }

    const failure = result.failure!;
    const triesRemain = ctx.temporalAttempt < runLimit;
    if (failure.retryable && triesRemain) {
      await this.record(() =>
        this.execution.appendLog(
          input.executionId,
          input.stepId,
          'warn',
          `Try ${ctx.temporalAttempt} failed (${failure.category}); retrying (a try that runs the activity is retried up to try ${runLimit})`,
        ), input.executionId);
      throw ApplicationFailure.retryable(failure.message, DISPATCH_FAILURE.TRANSIENT);
    }

    await this.record(() =>
      this.execution.recordStepResult({
        executionId: input.executionId,
        stepId: input.stepId,
        attempt: input.attempt,
        outcome: 'failed',
        ...(result.output !== undefined ? { output: result.output } : {}),
        failure: { category: failure.category, message: failure.message },
        logs,
      }), input.executionId);
    throw ApplicationFailure.nonRetryable(failure.message, failure.category);
  }

  /** ADR-021 §4.7: not recorded, audit security event, non-retryable. */
  private async rejectResult(
    input: DispatchStepInput,
    job: JobPayload,
    activity: ActivityDefinition,
    err: InvalidResultError,
  ): Promise<never> {
    this.logger.warn(`Rejected Worker Runtime result for execution ${input.executionId} step ${input.stepId}: ${err.check}`);
    try {
      await this.audit.record({
        actor: null,
        action: 'dispatch.invalid_result',
        targetType: 'execution',
        targetId: input.executionId,
        outcome: 'failure',
        severity: 'security',
        metadata: {
          stepId: input.stepId,
          attempt: input.attempt,
          jobId: job.jobId,
          activityType: activity.type,
          activityVersion: activity.version,
          check: err.check,
        },
      });
    } catch {
      // The security event must not be lost: let Temporal retry (a new job re-detects the problem).
      this.logger.error('Could not record the dispatch.invalid_result audit event');
      throw ApplicationFailure.retryable('Could not record the security event', DISPATCH_FAILURE.INFRASTRUCTURE);
    }
    throw ApplicationFailure.nonRetryable(err.message, DISPATCH_FAILURE.INVALID_RESULT);
  }

  /**
   * Ends a dispatch try that produced no verified result (C-1). Nothing is recorded as the step result. A try
   * that will be retried appends one warning line to the execution log (operator visibility) naming Temporal's
   * real try number; the final failure's message reaches `failExecution` through the interpreter.
   */
  private async failDispatch(
    input: DispatchStepInput,
    ctx: DispatchContext,
    limits: { maxTries: number; runLimit: number },
    failure: ClassifiedDispatchFailure,
  ): Promise<never> {
    const tryNo = ctx.temporalAttempt;
    const where = `execution ${input.executionId} step ${input.stepId}`;
    if (failure.kind === 'permanent') {
      const message = `Worker Runtime rejected the job (${failure.detail})`;
      this.logger.warn(`${message} on try ${tryNo}; not retried (${where})`);
      throw ApplicationFailure.nonRetryable(message, DISPATCH_FAILURE.PERMANENT);
    }

    const notReady = failure.kind === 'not_ready';
    const what = notReady ? `Worker Runtime not ready (${failure.detail})` : `Worker Runtime ${failure.detail}`;
    if (tryNo < (notReady ? limits.maxTries : limits.runLimit)) {
      const line = notReady
        ? `Try ${tryNo} of up to ${limits.maxTries}: ${what}; the job was not run; retrying`
        : `Try ${tryNo} failed: ${what}; the job may have run; retrying (up to try ${limits.runLimit})`;
      this.logger.warn(`${line} (${where})`);
      await this.record(() => this.execution.appendLog(input.executionId, input.stepId, 'warn', line), input.executionId);
      throw ApplicationFailure.retryable(what, DISPATCH_FAILURE.INFRASTRUCTURE);
    }

    const final = notReady
      ? `${what} on try ${tryNo} of ${limits.maxTries}; no tries left`
      : `${what} on try ${tryNo}; the job may have run, so it is not retried beyond try ${limits.runLimit}`;
    this.logger.error(`${final} (${where})`);
    throw ApplicationFailure.nonRetryable(final, DISPATCH_FAILURE.INFRASTRUCTURE);
  }

  /**
   * Verifies a received approval signal against the Approvals module's committed record (defence against
   * forged signals and against a signal delivered before the decision committed). PENDING is retried
   * (the decision may still be committing); anything inconsistent is UNVERIFIED and audited as a security event.
   */
  async verifyApprovalDecision(input: { executionId: string; stepId: string; approvalId: string }): Promise<VerifiedApprovalDecision> {
    const record = await this.guard('verifyApprovalDecision', () => this.approvals.getRecordedDecision(input.approvalId), input.executionId);
    if (record?.status === 'PENDING') {
      throw ApplicationFailure.retryable('Approval decision not committed yet', DISPATCH_FAILURE.INFRASTRUCTURE);
    }
    const consistent =
      record !== null &&
      record.executionId === input.executionId &&
      record.stepId === input.stepId &&
      (record.status === 'REJECTED' || (record.status === 'APPROVED' && record.decidedBy !== null && record.decidedBy !== record.requestedBy));
    if (consistent) return record.status as 'APPROVED' | 'REJECTED';
    await this.audit.record({
      actor: null,
      action: 'approval.signal_unverified',
      targetType: 'approval',
      targetId: input.approvalId,
      outcome: 'denied',
      severity: 'security',
      metadata: { executionId: input.executionId, stepId: input.stepId, recordedStatus: record?.status ?? null },
    });
    return 'UNVERIFIED';
  }

  /** Triggering user of the execution (ADR-009: may never approve), from the Execution public interface. */
  private async resolveRequester(executionId: string, stepId: string): Promise<string> {
    const context = await this.executions.getApprovalStepContext(executionId, stepId);
    return context.triggeredBy;
  }

  /** Wraps a recording call made from dispatchStep: generic retryable error, no internal details. */
  private async record<T>(fn: () => Promise<T>, executionId?: string): Promise<T> {
    return this.guard('recordStepResult', fn, executionId);
  }

  /**
   * `executionId` enables the CANCELLING check: a 409 caused by a concurrent cancel (the API sets
   * CANCELLING before cancelling the workflow) becomes EXECUTION_CANCELLING so the interpreter can finish
   * through markCancelled instead of failing.
   */
  private async guard<T>(operation: string, fn: () => Promise<T>, executionId?: string): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ApplicationFailure) throw err;
      if (err instanceof AppError && err.statusCode === 409 && executionId) {
        const status = await this.executions.getStatus(executionId).catch(() => null);
        if (status === 'CANCELLING') {
          throw ApplicationFailure.nonRetryable('Execution is being cancelled', EXECUTION_CANCELLING);
        }
      }
      if (err instanceof AppError && err.statusCode >= 400 && err.statusCode < 500) {
        throw ApplicationFailure.nonRetryable(`${operation} rejected (${err.code})`, STATE_REJECTED);
      }
      this.logger.error(`${operation} failed: ${err instanceof Error ? err.name : 'unknown error'}`);
      throw ApplicationFailure.retryable(`${operation} failed`, DISPATCH_FAILURE.INFRASTRUCTURE);
    }
  }
}

/**
 * Per-step Temporal options. Backoff (initial interval, coefficient, maximum interval) is the Registry's. The
 * maximum number of tries is the Registry's `maximumAttempts`, raised until the backoff covers
 * `notReadyWindowMs` (C-1), and never above `MAX_DISPATCH_TRIES` unless the Registry itself asks for more.
 * The extra tries are usable only by "not ready" failures (see `dispatchStep`).
 */
export function dispatchPlanFor(
  stepId: string,
  activity: Pick<ActivityDefinition, 'timeoutSeconds' | 'retry'> | undefined,
  notReadyWindowMs: number = RUNTIME_NOT_READY_WINDOW_MS,
): StepDispatchPlan {
  const timeoutSeconds = activity?.timeoutSeconds ?? 30;
  const retry = activity?.retry ?? { maximumAttempts: 1, initialIntervalSeconds: 1, backoffCoefficient: 2, maximumIntervalSeconds: 1 };
  const backoff = {
    initialIntervalMs: retry.initialIntervalSeconds * 1000,
    backoffCoefficient: retry.backoffCoefficient,
    maximumIntervalMs: retry.maximumIntervalSeconds * 1000,
  };
  return {
    stepId,
    startToCloseTimeoutMs: timeoutSeconds * 1000 + DISPATCH_TIMEOUT_MARGIN_MS,
    heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS,
    retry: { maximumAttempts: Math.max(retry.maximumAttempts, triesCovering(backoff, notReadyWindowMs)), ...backoff },
  };
}

/** Smallest number of tries whose Temporal backoff waits add up to at least `windowMs` (capped at MAX_DISPATCH_TRIES). */
export function triesCovering(
  backoff: { initialIntervalMs: number; backoffCoefficient: number; maximumIntervalMs: number },
  windowMs: number,
): number {
  let tries = 1;
  let waited = 0;
  let interval = backoff.initialIntervalMs;
  while (waited < windowMs && tries < MAX_DISPATCH_TRIES) {
    waited += Math.min(interval, backoff.maximumIntervalMs);
    interval *= backoff.backoffCoefficient;
    tries += 1;
  }
  return tries;
}

function classifyTransportError(err: WorkerRuntimeTransportError): ClassifiedDispatchFailure {
  if (err.reason === 'not_connected') return { kind: 'not_ready', detail: 'no connection' };
  return { kind: 'may_have_run', detail: err.reason };
}

/** A non-200 answer from the Worker Runtime. The error code is sanitised; nothing else from the body is used. */
function classifyRejectedJob(status: number, body: unknown): ClassifiedDispatchFailure {
  const rawCode = isRecord(body) && typeof body.error === 'string' ? body.error : '';
  const code = /^[A-Z_]{1,40}$/.test(rawCode) ? rawCode : 'UNKNOWN';
  const detail = `${status} ${code}`;
  if (status === 503 && NOT_READY_CODES.has(code)) return { kind: 'not_ready', detail };
  if (status >= 500 || status === 408 || status === 429 || code === 'JOB_REPLAYED') return { kind: 'may_have_run', detail };
  // INVALID_SIGNATURE, JOB_EXPIRED, JOB_NOT_YET_VALID, INVALID_ENVELOPE, REGISTRY_VERSION_MISMATCH, ...
  return { kind: 'permanent', detail };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Activity functions for `Worker.create({ activities })`, bound to the Nest-managed instance. */
export function createActivityHandlers(a: ControlPlaneActivities): InterpreterActivities {
  return {
    prepareExecution: (input) => a.prepareExecution(input),
    markRunning: (id) => a.markRunning(id),
    markStepRunning: (id, stepId, attempt) => a.markStepRunning(id, stepId, attempt),
    requestApproval: (input) => a.requestApproval(input),
    verifyApprovalDecision: (input) => a.verifyApprovalDecision(input),
    resumeAfterApproval: (id, stepId) => a.resumeAfterApproval(id, stepId),
    expireApproval: (approvalId) => a.expireApproval(approvalId),
    completeExecution: (id) => a.completeExecution(id),
    failExecution: (id, failure) => a.failExecution(id, failure),
    markTimedOut: (id, failure) => a.markTimedOut(id, failure),
    markCancelled: (id) => a.markCancelled(id),
    cancelPendingApprovals: (id) => a.cancelPendingApprovals(id),
    dispatchStep: (input) => a.dispatchStep(input),
  };
}
