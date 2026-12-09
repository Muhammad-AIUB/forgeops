import { Inject, Injectable, Logger } from '@nestjs/common';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import {
  REGISTRY_VERSION,
  findActivity,
  type ActivityDefinition,
  type FailureCategory,
  type JobPayload,
  type SignedJob,
} from '@forgeops/contracts';
import { PersistenceTimeoutError } from '../../common/database/bounded-transaction';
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
 * Hard limit for each database write the dispatch activity makes after sending a job (recording the result,
 * a step log line, the invalid-result audit event). The Execution and Audit modules bound the same writes a
 * little earlier (`CONTROL_PLANE_WRITE_BOUNDS`: statement, lock and idle-in-transaction timeouts, pool wait);
 * this is the activity's own backstop. A write that times out is an infrastructure error after the job may
 * have run, so it follows the Registry limit (Medium-1). Together with `STATUS_CHECK_TIMEOUT_MS` it stays inside
 * the start-to-close margin left after the HTTP timeout (DISPATCH_TIMEOUT_MARGIN_MS − HTTP_TIMEOUT_MARGIN_MS).
 */
export const DISPATCH_PERSISTENCE_DEADLINE_MS = 9_000;
/** Limit for the CANCELLING check after a rejected write (a read; if it does not answer, the write's error stands). */
export const STATUS_CHECK_TIMEOUT_MS = 2_000;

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

/**
 * A dispatch try in which the job may have run (Medium-1): the Worker Runtime answered 200, or answered with
 * a result too large to read. An infrastructure error after this point (recording the verified result, writing
 * the security audit event, checking the result) is retryable only while `tryNo < runLimit`; at or beyond the
 * Registry limit it is thrown non-retryable, so it can never use the extra "not ready" tries.
 */
interface MayHaveRunTry {
  tryNo: number;
  runLimit: number;
}

function retriesExhausted(t: MayHaveRunTry): boolean {
  return t.tryNo >= t.runLimit;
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
 * - any other error → retryable INFRASTRUCTURE with a generic message (details only in the local log); in
 *   dispatchStep, after the job may have run, non-retryable once the Registry try limit is reached (Medium-1).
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
   * tries that may have run the activity. Every error this activity throws once the job may have reached the
   * Worker Runtime is retryable only on a try below `runLimit` and non-retryable from it on: a "may have run"
   * transport failure, a failed outcome, a failure to record a verified result or the invalid-result audit
   * event, an unexpected error while checking the result (Medium-1, see `MayHaveRunTry`). Only "not ready"
   * failures (the job certainly did not run) are retried beyond `runLimit`, up to `maxTries`. Plans recorded
   * before C-1 have `maxTries === runLimit` and behave as before.
   *
   * Two limits of this bound (FAILURE_HANDLING.md §2.1):
   * - a try that Temporal itself ends (heartbeat or start-to-close timeout, Control Plane Worker crash) never
   *   reaches this code, so Temporal retries it up to `maxTries` even if the job ran;
   * - `runLimit` is compared with Temporal's try number, which "not ready" tries also use, so a restart before
   *   the job runs leaves fewer (possibly no) retries for a try that then fails after running (Medium-2).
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
    // Heartbeats cover the whole try: the request AND the database writes after it. Before, they stopped after
    // the request, so a write that hung for longer than the heartbeat timeout let Temporal end the try and retry
    // it up to the plan's tries, past the Registry limit (Medium-1 hang gap). Every write after the request is
    // bounded (`record`, `rejectResult`), so the heartbeats, and the try, end in bounded time.
    ctx.heartbeat();
    const heartbeat = setInterval(() => ctx.heartbeat(), HEARTBEAT_INTERVAL_MS);
    try {
      return await this.sendAndRecord(input, ctx, activity, job, signed, keys.workerRuntimePublicKeys, { maxTries, runLimit });
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** The part of a dispatch try from sending the signed job to recording its result (heartbeats run throughout). */
  private async sendAndRecord(
    input: DispatchStepInput,
    ctx: DispatchContext,
    activity: ActivityDefinition,
    job: JobPayload,
    signed: SignedJob,
    workerRuntimePublicKeys: Parameters<typeof verifyResult>[3],
    { maxTries, runLimit }: { maxTries: number; runLimit: number },
  ): Promise<DispatchStepResult> {
    const mayHaveRun: MayHaveRunTry = { tryNo: ctx.temporalAttempt, runLimit };
    let response;
    try {
      response = await this.workerRuntime.postJob(signed, {
        timeoutMs: activity.timeoutSeconds * 1000 + HTTP_TIMEOUT_MARGIN_MS,
        signal: ctx.cancellationSignal,
      });
    } catch (err) {
      if (err instanceof WorkerRuntimeTransportError) {
        if (err.reason === 'too_large') return this.rejectResult(input, job, activity, new InvalidResultError('output_size'), mayHaveRun);
        if (err.reason === 'aborted') throw new CancelledFailure('Dispatch was cancelled');
        return this.failDispatch(input, ctx, { maxTries, runLimit }, classifyTransportError(err));
      }
      return this.failDispatch(input, ctx, { maxTries, runLimit }, { kind: 'may_have_run', detail: 'request failed' });
    }

    if (response.status !== 200) {
      return this.failDispatch(input, ctx, { maxTries, runLimit }, classifyRejectedJob(response.status, response.body));
    }

    let result;
    try {
      result = verifyResult(response.body, job, activity, workerRuntimePublicKeys);
    } catch (err) {
      if (err instanceof InvalidResultError) return this.rejectResult(input, job, activity, err, mayHaveRun);
      // Not a verdict on the result but a failure to check it: the job may have run (Medium-1).
      this.logger.error(`Could not check the Worker Runtime result: ${err instanceof Error ? err.name : 'unknown error'}`);
      return this.failDispatch(input, ctx, { maxTries, runLimit }, { kind: 'may_have_run', detail: 'result could not be checked' });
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
        }), input.executionId, mayHaveRun);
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
      }), input.executionId, mayHaveRun);
    throw ApplicationFailure.nonRetryable(failure.message, failure.category);
  }

  /**
   * ADR-021 §4.7: not recorded, audit security event, non-retryable. If the audit write fails, a try below the
   * Registry limit is retried so the event is not lost (a new job re-detects the problem); at the limit the step
   * ends as INVALID_RESULT anyway (Medium-1: the job may have run), and the failure reaches `failExecution`.
   */
  private async rejectResult(
    input: DispatchStepInput,
    job: JobPayload,
    activity: ActivityDefinition,
    err: InvalidResultError,
    mayHaveRun: MayHaveRunTry,
  ): Promise<never> {
    this.logger.warn(`Rejected Worker Runtime result for execution ${input.executionId} step ${input.stepId}: ${err.check}`);
    try {
      const workspaceId = await this.withPersistenceDeadline(this.executions.getWorkspaceId(input.executionId));
      await this.withPersistenceDeadline(this.audit.recordBounded({
        workspaceId,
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
      }));
    } catch (auditErr) {
      const reason = auditErr instanceof PersistenceTimeoutError ? 'timed out' : 'failed';
      this.logger.error(`Recording the dispatch.invalid_result audit event ${reason} (try ${mayHaveRun.tryNo})`);
      if (retriesExhausted(mayHaveRun)) {
        throw ApplicationFailure.nonRetryable(
          `${err.message}; the security event could not be recorded and the job may have run, so it is not retried beyond try ${mayHaveRun.runLimit}`,
          DISPATCH_FAILURE.INVALID_RESULT,
        );
      }
      // The security event must not be lost: let Temporal retry (a new job re-detects the problem).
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
      workspaceId: record?.workspaceId ?? (await this.executions.getWorkspaceId(input.executionId)),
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

  /**
   * Hard deadline of each dispatch write (`DISPATCH_PERSISTENCE_DEADLINE_MS`). Tests shorten it; nothing else
   * should change it.
   */
  persistenceDeadlineMs = DISPATCH_PERSISTENCE_DEADLINE_MS;

  /**
   * Wraps a recording call made from dispatchStep: generic error, no internal details, and a hard deadline
   * (a write that does not finish in time is an infrastructure error, `PersistenceTimeoutError`). With
   * `mayHaveRun`, an infrastructure error is non-retryable once the try reached the Registry limit (Medium-1).
   */
  private async record<T>(fn: () => Promise<T>, executionId?: string, mayHaveRun?: MayHaveRunTry): Promise<T> {
    return this.guard('recordStepResult', () => this.withPersistenceDeadline(fn()), executionId, mayHaveRun, STATUS_CHECK_TIMEOUT_MS);
  }

  /**
   * Rejects with `PersistenceTimeoutError` if `work` has not settled within the persistence deadline. The modules
   * end the database operation itself (their own, slightly shorter bounds close the connection, and an uncommitted
   * transaction is rolled back); this only guarantees the activity stops waiting.
   */
  private withPersistenceDeadline<T>(work: Promise<T>): Promise<T> {
    return withTimeout(work, this.persistenceDeadlineMs, () => new PersistenceTimeoutError());
  }

  /**
   * `executionId` enables the CANCELLING check: a 409 caused by a concurrent cancel (the API sets
   * CANCELLING before cancelling the workflow) becomes EXECUTION_CANCELLING so the interpreter can finish
   * through markCancelled instead of failing.
   *
   * `mayHaveRun` (dispatch only): the job may already have run in this try. An infrastructure error (a database
   * error or a `PersistenceTimeoutError`) is then retried only below the Registry limit; at the limit it ends the
   * step (non-retryable INFRASTRUCTURE), so a failure to persist a verified result never uses the extra "not
   * ready" tries (Medium-1). `statusCheckTimeoutMs` (dispatch only) bounds the CANCELLING check.
   */
  private async guard<T>(
    operation: string,
    fn: () => Promise<T>,
    executionId?: string,
    mayHaveRun?: MayHaveRunTry,
    statusCheckTimeoutMs?: number,
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ApplicationFailure) throw err;
      if (err instanceof AppError && err.statusCode === 409 && executionId) {
        const check = this.executions.getStatus(executionId);
        const status = await (statusCheckTimeoutMs === undefined ? check : withTimeout(check, statusCheckTimeoutMs, () => new Error('status check timed out'))).catch(
          () => null,
        );
        if (status === 'CANCELLING') {
          throw ApplicationFailure.nonRetryable('Execution is being cancelled', EXECUTION_CANCELLING);
        }
      }
      if (err instanceof AppError && err.statusCode >= 400 && err.statusCode < 500) {
        throw ApplicationFailure.nonRetryable(`${operation} rejected (${err.code})`, STATE_REJECTED);
      }
      const what = err instanceof PersistenceTimeoutError ? 'timed out' : 'failed';
      this.logger.error(`${operation} ${what}: ${err instanceof Error ? err.name : 'unknown error'}`);
      if (mayHaveRun && retriesExhausted(mayHaveRun)) {
        throw ApplicationFailure.nonRetryable(
          `${operation} ${what} on try ${mayHaveRun.tryNo}; the job may have run, so it is not retried beyond try ${mayHaveRun.runLimit}`,
          DISPATCH_FAILURE.INFRASTRUCTURE,
        );
      }
      throw ApplicationFailure.retryable(`${operation} ${what}`, DISPATCH_FAILURE.INFRASTRUCTURE);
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

/** Rejects with `onTimeout()` unless `work` settles within `ms`. `work` is not cancelled (see its callers). */
function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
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
