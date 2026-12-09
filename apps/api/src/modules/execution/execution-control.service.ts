import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import { and, eq, lt, sql } from 'drizzle-orm';
import {
  FAILURE_CATEGORIES,
  isTerminalExecutionStatus,
  LOG_LEVELS,
  type ExecutionStatus,
  type FailureCategory,
  type LogLevel,
  type OrchestrationWorkflowState,
} from '@forgeops/contracts';
import type { ActorRef } from '../../common/auth/auth-user';
import { boundedTransaction, CONTROL_PLANE_WRITE_BOUNDS } from '../../common/database/bounded-transaction';
import { PG_POOL, type DbOrTx, type Tx } from '../../common/database/database.module';
import { AppError } from '../../common/errors/app-error';
import { AuditService } from '../audit/audit.service';
import { executionLogs, executions, executionStepResults, executionSteps, type ExecutionRow, type ExecutionStepRow } from './execution.schema';
import { ExecutionStateStore, executionNotFound } from './execution-state.store';
import { boundLogMessage, boundReason, LOG_LIMIT_WARNING, LOG_LIMITS, logSlotAction, stepResultHash } from './execution.util';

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

/** Safe, user-facing failure reasons for reconciled executions (no Temporal identifiers or error text). */
const ORPHAN_REASON: Partial<Record<OrchestrationWorkflowState, string>> = {
  terminated: 'The orchestration workflow was terminated outside ForgeOps; the execution could not finish.',
  failed: 'The orchestration workflow failed before the execution recorded its outcome.',
  timed_out: 'The orchestration workflow timed out before the execution recorded its outcome.',
  cancelled: 'The orchestration workflow was cancelled outside ForgeOps; the execution could not finish.',
  not_found: 'The orchestration workflow no longer exists; the execution could not finish.',
};

function stepNotFound(stepId: string): AppError {
  return AppError.notFound(`Execution step "${stepId}"`, 'STEP_NOT_FOUND');
}

function stateConflict(message: string, details?: unknown): AppError {
  return AppError.conflict('INVALID_STATE_TRANSITION', message, details);
}

function assertAttempt(attempt: number): void {
  if (!Number.isInteger(attempt) || attempt < 1) throw AppError.badRequest('INVALID_ATTEMPT', 'attempt must be a positive integer.');
}

/**
 * Execution module public interface used by the Control Plane Worker activities (ADR-021).
 * The Execution module is the only writer of execution state. Every method is idempotent (a repeat of an
 * already-applied change is a no-op) and rejects invalid state transitions with 409 INVALID_STATE_TRANSITION
 * (EXECUTION_STATE_MACHINE.md §7). Each method runs in one transaction holding the execution row lock.
 */
@Injectable()
export class ExecutionControlService {
  constructor(
    private readonly store: ExecutionStateStore,
    private readonly audit: AuditService,
    @Inject(PG_POOL) private readonly pool: Pool,
  ) {}

  private get db() {
    return this.store.db;
  }

  /** QUEUED → RUNNING; sets startedAt. */
  async markRunning(executionId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const row = await this.store.lock(tx, executionId);
      if (row.status === 'RUNNING') return; // repeat
      // Only the initial start; WAITING_FOR_APPROVAL → RUNNING goes through resumeAfterApproval.
      if (row.status !== 'QUEUED') throw stateConflict(`Execution cannot move from ${row.status} to RUNNING.`, { from: row.status, to: 'RUNNING' });
      await this.store.transition(tx, row, 'RUNNING', { startedAt: row.startedAt ?? new Date() });
    });
  }

  /** Marks a step RUNNING for a logical attempt and makes it the current step. Execution must be RUNNING. */
  async markStepRunning(executionId: string, stepId: string, attempt: number): Promise<void> {
    assertAttempt(attempt);
    await this.db.transaction(async (tx) => {
      const row = await this.store.lock(tx, executionId);
      const step = await this.lockStep(tx, executionId, stepId);
      if (step.status === 'RUNNING' && step.attempt === attempt) return; // repeat
      if (row.status !== 'RUNNING') {
        throw stateConflict(`A step cannot start while the execution is ${row.status}.`, { status: row.status });
      }
      const restartable =
        step.status === 'PENDING' ||
        ((step.status === 'FAILED' || step.status === 'RUNNING') && attempt > step.attempt);
      if (!restartable || attempt < step.attempt) {
        throw stateConflict(`Step "${stepId}" cannot start attempt ${attempt} from ${step.status} (attempt ${step.attempt}).`, {
          stepStatus: step.status,
          attempt: step.attempt,
        });
      }
      if (step.approvalRequired && !step.approvedAt) {
        throw AppError.conflict('APPROVAL_REQUIRED', `Step "${stepId}" requires an approval before it can run.`);
      }
      const now = new Date();
      await tx
        .update(executionSteps)
        .set({ status: 'RUNNING', attempt, startedAt: step.startedAt ?? now, completedAt: null, failureCategory: null, failureReason: null })
        .where(eq(executionSteps.id, step.id));
      await tx.update(executions).set({ currentStepId: stepId, updatedAt: now }).where(eq(executions.id, executionId));
    });
  }

  /** RUNNING → WAITING_FOR_APPROVAL for an approval-required step; remembers the approval request id. */
  async markWaitingForApproval(executionId: string, stepId: string, approvalId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const row = await this.store.lock(tx, executionId);
      const step = await this.lockStep(tx, executionId, stepId);
      if (row.status === 'WAITING_FOR_APPROVAL') {
        if (row.pendingApprovalId === approvalId && row.currentStepId === stepId) return; // repeat
        throw stateConflict('The execution is already waiting for a different approval.');
      }
      if (!step.approvalRequired) {
        throw AppError.conflict('STEP_APPROVAL_NOT_REQUIRED', `Step "${stepId}" does not require approval.`);
      }
      if (step.status !== 'PENDING') {
        throw stateConflict(`Step "${stepId}" cannot wait for approval from ${step.status}.`, { stepStatus: step.status });
      }
      await this.store.transition(tx, row, 'WAITING_FOR_APPROVAL', { currentStepId: stepId, pendingApprovalId: approvalId });
      await tx.update(executionSteps).set({ status: 'WAITING_FOR_APPROVAL' }).where(eq(executionSteps.id, step.id));
    });
  }

  /** WAITING_FOR_APPROVAL → RUNNING after an approval; the step returns to PENDING and may then run. */
  async resumeAfterApproval(executionId: string, stepId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const row = await this.store.lock(tx, executionId);
      const step = await this.lockStep(tx, executionId, stepId);
      if (row.status === 'RUNNING' && step.approvedAt) return; // repeat
      if (row.status === 'WAITING_FOR_APPROVAL' && row.currentStepId !== stepId) {
        throw stateConflict(`The execution is waiting for step "${row.currentStepId}", not "${stepId}".`);
      }
      await this.store.transition(tx, row, 'RUNNING', { pendingApprovalId: null });
      if (step.status !== 'WAITING_FOR_APPROVAL') {
        throw stateConflict(`Step "${stepId}" is not waiting for approval.`, { stepStatus: step.status });
      }
      await tx.update(executionSteps).set({ status: 'PENDING', approvedAt: new Date() }).where(eq(executionSteps.id, step.id));
    });
  }

  /**
   * Records a step result idempotently by executionId + stepId + attempt (ADR-001). First wins.
   * An identical duplicate is ignored; a conflicting duplicate is not applied and is audited as a security event.
   *
   * Bounded (CONTROL_PLANE_WRITE_BOUNDS): called by the dispatch activity after a job may have run, so a hung
   * database must end in an error inside the activity, not in a Temporal timeout. The result row, step update,
   * result logs and conflict audit event still commit together or not at all.
   */
  async recordStepResult(input: StepResultInput): Promise<StepResultOutcome> {
    assertAttempt(input.attempt);
    if (input.outcome !== 'succeeded' && input.outcome !== 'failed') {
      throw AppError.badRequest('INVALID_STEP_RESULT', 'outcome must be succeeded or failed.');
    }
    if (input.failure && !FAILURE_CATEGORIES.includes(input.failure.category)) {
      throw AppError.badRequest('INVALID_STEP_RESULT', 'Unknown failure category.');
    }
    const failure =
      input.outcome === 'failed' ? (input.failure ?? { category: 'PERMANENT' as const, message: 'The step failed.' }) : undefined;
    const resultHash = stepResultHash({ outcome: input.outcome, output: input.output, failure });

    return boundedTransaction(this.pool, CONTROL_PLANE_WRITE_BOUNDS, async (tx) => {
      const row = await this.store.lock(tx, input.executionId);
      const [existing] = await tx
        .select()
        .from(executionStepResults)
        .where(
          and(
            eq(executionStepResults.executionId, input.executionId),
            eq(executionStepResults.stepId, input.stepId),
            eq(executionStepResults.attempt, input.attempt),
          ),
        )
        .limit(1);
      if (existing) {
        if (existing.resultHash === resultHash) return { applied: false, duplicate: 'identical' as const };
        await this.audit.record(
          {
            workspaceId: row.workspaceId,
            actor: null,
            action: 'execution.step_result_conflict',
            targetType: 'execution',
            targetId: input.executionId,
            outcome: 'denied',
            severity: 'security',
            metadata: {
              stepId: input.stepId,
              attempt: input.attempt,
              storedOutcome: existing.outcome,
              incomingOutcome: input.outcome,
              storedDigest: existing.resultHash,
              incomingDigest: resultHash,
            },
          },
          tx,
        );
        return { applied: false, duplicate: 'conflicting' as const };
      }

      if (row.status !== 'RUNNING' && row.status !== 'CANCELLING') {
        throw stateConflict(`A step result cannot be recorded while the execution is ${row.status}.`, { status: row.status });
      }
      const step = await this.lockStep(tx, input.executionId, input.stepId);
      if (step.status !== 'RUNNING' || step.attempt !== input.attempt) {
        throw stateConflict(`Step "${input.stepId}" is not running attempt ${input.attempt}.`, {
          stepStatus: step.status,
          attempt: step.attempt,
        });
      }

      const now = new Date();
      await tx.insert(executionStepResults).values({
        executionId: input.executionId,
        stepId: input.stepId,
        attempt: input.attempt,
        outcome: input.outcome,
        output: input.output ?? null,
        failureCategory: failure?.category ?? null,
        failureReason: failure ? boundReason(failure.message) : null,
        resultHash,
      });
      await tx
        .update(executionSteps)
        .set({
          status: input.outcome === 'succeeded' ? 'SUCCEEDED' : 'FAILED',
          output: input.output ?? null,
          failureCategory: failure?.category ?? null,
          failureReason: failure ? boundReason(failure.message) : null,
          completedAt: now,
        })
        .where(eq(executionSteps.id, step.id));
      for (const log of input.logs ?? []) {
        await this.insertLog(tx, input.executionId, input.stepId, log.level, log.message);
      }
      return { applied: true, duplicate: null };
    });
  }

  /** → COMPLETED. Steps are left as they are. */
  async completeExecution(executionId: string): Promise<void> {
    const ended = await this.db.transaction(async (tx) => {
      const row = await this.store.lock(tx, executionId);
      const applied = await this.store.transition(tx, row, 'COMPLETED', {
        completedAt: new Date(),
        currentStepId: null,
        pendingApprovalId: null,
      });
      if (!applied) return false;
      await this.auditTransition(tx, row, 'execution.completed', 'info');
      await this.store.notifyTerminal(tx, row);
      return true;
    });
    if (ended) await this.store.runTerminalListeners(executionId);
  }

  /**
   * → FAILED with a category and reason. The failing step (if given) becomes FAILED; later steps SKIPPED.
   * For APPROVAL_REJECTED the rejection itself is already audited by Approvals (ADR-007 F3).
   */
  async failExecution(executionId: string, failure: { category: FailureCategory; reason: string; stepId?: string }): Promise<void> {
    if (!FAILURE_CATEGORIES.includes(failure.category)) throw AppError.badRequest('INVALID_FAILURE', 'Unknown failure category.');
    const reason = boundReason(failure.reason);
    const ended = await this.db.transaction(async (tx) => {
      const row = await this.store.lock(tx, executionId);
      const applied = await this.store.transition(tx, row, 'FAILED', {
        failureCategory: failure.category,
        failureReason: reason,
        completedAt: new Date(),
        currentStepId: null,
        pendingApprovalId: null,
      });
      if (!applied) return false;
      await this.store.settleSteps(tx, executionId, {
        failStepId: failure.stepId,
        failure: { category: failure.category, reason },
        activeTo: 'CANCELLED',
      });
      await this.auditTransition(tx, row, 'execution.failed', 'warning', {
        category: failure.category,
        reason,
        stepId: failure.stepId ?? null,
      });
      await this.store.notifyTerminal(tx, row);
      return true;
    });
    if (ended) await this.store.runTerminalListeners(executionId);
  }

  /**
   * Orchestration reconciliation (ADR-023): → FAILED with ORCHESTRATION_WORKFLOW_UNAVAILABLE because the
   * execution's Temporal workflow is definitely gone (terminated, failed outside the interpreter, timed out,
   * cancelled without a ForgeOps cancel, or not found). Called only by ExecutionReconciliationService after
   * it has that evidence. Under the execution row lock the status is re-read: an execution that became
   * terminal meanwhile (interpreter, cancel, timeout or another reconciler) is left unchanged and reported
   * `already_terminal`, so repeated and concurrent reconciliation applies the transition at most once.
   * Approval records are never touched: a committed decision stays as it is.
   */
  async failOrphanedExecution(
    executionId: string,
    evidence: { workflowState: OrchestrationWorkflowState; source: 'scan' | 'operator'; actor?: ActorRef | null; requestId?: string | null },
  ): Promise<{ outcome: 'reconciled_failed' | 'already_terminal'; status: ExecutionStatus }> {
    const category: FailureCategory = 'ORCHESTRATION_WORKFLOW_UNAVAILABLE';
    const reason = ORPHAN_REASON[evidence.workflowState] ?? ORPHAN_REASON.not_found!;
    const result = await this.db.transaction(async (tx) => {
      const row = await this.store.lock(tx, executionId);
      const metadata = {
        workflowState: evidence.workflowState,
        previousStatus: row.status,
        approvalId: row.pendingApprovalId,
        stepId: row.currentStepId,
        cancelRequested: row.cancelRequestedAt !== null,
        source: evidence.source,
      };
      const auditBase = {
        workspaceId: row.workspaceId,
        actor: evidence.actor ?? null,
        targetType: 'execution',
        targetId: row.id,
        requestId: evidence.requestId ?? null,
      };
      if (isTerminalExecutionStatus(row.status)) {
        await this.audit.record(
          { ...auditBase, action: 'execution.reconciliation_skipped', outcome: 'success', severity: 'info', metadata: { ...metadata, reason: 'already_terminal' } },
          tx,
        );
        return { outcome: 'already_terminal' as const, status: row.status };
      }
      await this.audit.record(
        { ...auditBase, action: 'execution.orchestration_workflow_lost', outcome: 'failure', severity: 'warning', metadata: { ...metadata, failureCode: category } },
        tx,
      );
      const stepId = row.currentStepId ?? undefined;
      await this.store.transition(tx, row, 'FAILED', {
        failureCategory: category,
        failureReason: reason,
        completedAt: new Date(),
        currentStepId: null,
        pendingApprovalId: null,
      });
      await this.store.settleSteps(tx, executionId, { failStepId: stepId, failure: { category, reason }, activeTo: 'CANCELLED' });
      await this.auditTransition(tx, row, 'execution.failed', 'warning', { category, reason, stepId: stepId ?? null });
      await this.audit.record(
        { ...auditBase, action: 'execution.reconciled', outcome: 'success', severity: 'warning', metadata: { ...metadata, result: 'FAILED', failureCode: category } },
        tx,
      );
      await this.store.notifyTerminal(tx, row);
      return { outcome: 'reconciled_failed' as const, status: 'FAILED' as const };
    });
    // After the commit: Approvals invalidates any still-PENDING request (L4.5); its sweep retries if this fails.
    if (result.outcome === 'reconciled_failed') await this.store.runTerminalListeners(executionId);
    return result;
  }

  /** CANCELLING (or QUEUED) → CANCELLED after the interpreter's cleanup. Active steps CANCELLED, pending SKIPPED. */
  async markCancelled(executionId: string): Promise<void> {
    const applied = await this.db.transaction(async (tx) => {
      const row = await this.store.lock(tx, executionId);
      const changed = await this.store.transition(tx, row, 'CANCELLED', {
        completedAt: new Date(),
        currentStepId: null,
        pendingApprovalId: null,
      });
      if (!changed) return false;
      await this.store.settleSteps(tx, executionId, { activeTo: 'CANCELLED' });
      await this.auditTransition(tx, row, 'execution.cancelled', 'info', { cancelRequestedBy: row.cancelRequestedBy });
      return true;
    });
    if (applied) {
      await this.store.runCancellationListeners(executionId);
      await this.store.runTerminalListeners(executionId);
    }
  }

  /** → TIMED_OUT (activity timeout, or approval timeout when the step was waiting for approval, ADR-007 F3). */
  async markTimedOut(executionId: string, failure: { reason: string; stepId?: string }): Promise<void> {
    const reason = boundReason(failure.reason);
    const ended = await this.db.transaction(async (tx) => {
      const row = await this.store.lock(tx, executionId);
      let category: FailureCategory = row.status === 'WAITING_FOR_APPROVAL' ? 'APPROVAL_TIMED_OUT' : 'TIMEOUT';
      if (failure.stepId) {
        const [step] = await tx
          .select({ status: executionSteps.status })
          .from(executionSteps)
          .where(and(eq(executionSteps.executionId, executionId), eq(executionSteps.stepId, failure.stepId)));
        if (step?.status === 'WAITING_FOR_APPROVAL') category = 'APPROVAL_TIMED_OUT';
      }
      const applied = await this.store.transition(tx, row, 'TIMED_OUT', {
        failureCategory: category,
        failureReason: reason,
        completedAt: new Date(),
        currentStepId: null,
        pendingApprovalId: null,
      });
      if (!applied) return false;
      await this.store.settleSteps(tx, executionId, {
        failStepId: failure.stepId,
        failure: { category, reason },
        activeTo: 'CANCELLED',
      });
      await this.auditTransition(tx, row, 'execution.timed_out', 'warning', { category, reason, stepId: failure.stepId ?? null });
      await this.store.notifyTerminal(tx, row);
      return true;
    });
    if (ended) await this.store.runTerminalListeners(executionId);
  }

  /**
   * Appends a bounded log entry: messages are cut to 1000 characters; at most 2000 entries per execution,
   * the last slot being a single warning. Extra entries are dropped silently. Bounded like `recordStepResult`
   * (the dispatch activity logs retried tries); the slot update and the insert are one transaction.
   */
  async appendLog(executionId: string, stepId: string | null, level: LogLevel, message: string): Promise<void> {
    await boundedTransaction(this.pool, CONTROL_PLANE_WRITE_BOUNDS, (tx) => this.insertLog(tx, executionId, stepId, level, message));
  }

  // ---------------------------------------------------------------- helpers

  private async insertLog(db: DbOrTx, executionId: string, stepId: string | null, level: LogLevel, message: string): Promise<void> {
    if (!LOG_LEVELS.includes(level)) throw AppError.badRequest('INVALID_LOG_LEVEL', 'Unknown log level.');
    const [slot] = await db
      .update(executions)
      .set({ logCount: sql`${executions.logCount} + 1` })
      .where(and(eq(executions.id, executionId), lt(executions.logCount, LOG_LIMITS.maxEntriesPerExecution)))
      .returning({ n: executions.logCount });
    if (!slot) {
      if (!(await this.store.find(executionId, db))) throw executionNotFound();
      return; // limit reached: dropped
    }
    const action = logSlotAction(slot.n);
    if (action === 'drop') return;
    await db.insert(executionLogs).values(
      action === 'store'
        ? { executionId, stepId, level, message: boundLogMessage(message) }
        : { executionId, stepId: null, level: 'warn', message: LOG_LIMIT_WARNING },
    );
  }

  private async lockStep(tx: Tx, executionId: string, stepId: string): Promise<ExecutionStepRow> {
    const [step] = await tx
      .select()
      .from(executionSteps)
      .where(and(eq(executionSteps.executionId, executionId), eq(executionSteps.stepId, stepId)))
      .for('update');
    if (!step) throw stepNotFound(stepId);
    return step;
  }

  private async auditTransition(
    tx: Tx,
    row: ExecutionRow,
    action: string,
    severity: 'info' | 'warning',
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    await this.audit.record(
      {
        workspaceId: row.workspaceId,
        actor: null,
        action,
        targetType: 'execution',
        targetId: row.id,
        outcome: action === 'execution.completed' || action === 'execution.cancelled' ? 'success' : 'failure',
        severity,
        metadata: { workflowId: row.workflowId, versionNumber: row.versionNumber, ...metadata },
      },
      tx,
    );
  }
}
