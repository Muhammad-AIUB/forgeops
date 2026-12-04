import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { canTransitionExecution, type ExecutionStatus, type FailureCategory } from '@forgeops/contracts';
import { DRIZZLE, type Database, type DbOrTx, type Tx } from '../../common/database/database.module';
import { AppError } from '../../common/errors/app-error';
import { NotificationsService } from '../notifications/notifications.service';
import { executions, executionSteps, type ExecutionRow } from './execution.schema';

export type CancellationListener = (executionId: string) => Promise<void>;
/** Called after an execution reached a terminal state (COMPLETED, FAILED, CANCELLED, TIMED_OUT). */
export type TerminalListener = (executionId: string) => Promise<void>;

export function executionNotFound(): AppError {
  return AppError.notFound('Execution', 'EXECUTION_NOT_FOUND');
}

export function invalidTransition(from: ExecutionStatus, to: ExecutionStatus): AppError {
  return AppError.conflict('INVALID_STATE_TRANSITION', `Execution cannot move from ${from} to ${to}.`, { from, to });
}

/** How unfinished steps are closed when an execution reaches a terminal state. */
export interface SettleStepsOptions {
  /** The step that caused the terminal state; it is marked FAILED with the given failure. */
  failStepId?: string;
  failure?: { category: FailureCategory; reason: string };
  /** What still-RUNNING / WAITING steps (other than failStepId) become. */
  activeTo: 'CANCELLED' | 'SKIPPED';
}

/**
 * Internal (not exported from the module) primitives shared by ExecutionService and
 * ExecutionControlService: row locking, validated transitions, step settlement, terminal notifications
 * and the cancellation listener registry used by Approvals (Approvals → Execution, ADR-007 F1).
 */
@Injectable()
export class ExecutionStateStore {
  private readonly logger = new Logger(ExecutionStateStore.name);
  private readonly cancellationListeners: CancellationListener[] = [];
  private readonly terminalListeners: TerminalListener[] = [];

  constructor(
    @Inject(DRIZZLE) readonly db: Database,
    private readonly notifications: NotificationsService,
  ) {}

  async lock(tx: Tx, executionId: string): Promise<ExecutionRow> {
    const [row] = await tx.select().from(executions).where(eq(executions.id, executionId)).for('update');
    if (!row) throw executionNotFound();
    return row;
  }

  async find(executionId: string, db: DbOrTx = this.db): Promise<ExecutionRow | null> {
    const [row] = await db.select().from(executions).where(eq(executions.id, executionId)).limit(1);
    return row ?? null;
  }

  /**
   * Applies `row.status → to` after validating it against the state machine.
   * Returns false (no-op) when the execution is already in `to`; throws 409 for an invalid transition.
   */
  async transition(tx: Tx, row: ExecutionRow, to: ExecutionStatus, patch: Partial<ExecutionRow> = {}): Promise<boolean> {
    if (row.status === to) return false;
    if (!canTransitionExecution(row.status, to)) throw invalidTransition(row.status, to);
    const { id: _id, ...rest } = patch;
    await tx
      .update(executions)
      .set({ ...rest, status: to, updatedAt: new Date() })
      .where(eq(executions.id, row.id));
    Object.assign(row, rest, { status: to });
    return true;
  }

  async settleSteps(tx: Tx, executionId: string, options: SettleStepsOptions): Promise<void> {
    const now = new Date();
    if (options.failStepId && options.failure) {
      await tx
        .update(executionSteps)
        .set({
          status: 'FAILED',
          failureCategory: options.failure.category,
          failureReason: options.failure.reason,
          completedAt: now,
        })
        .where(
          and(
            eq(executionSteps.executionId, executionId),
            eq(executionSteps.stepId, options.failStepId),
            inArray(executionSteps.status, ['PENDING', 'RUNNING', 'WAITING_FOR_APPROVAL']),
          ),
        );
    }
    await tx
      .update(executionSteps)
      .set({ status: options.activeTo, completedAt: now })
      .where(and(eq(executionSteps.executionId, executionId), inArray(executionSteps.status, ['RUNNING', 'WAITING_FOR_APPROVAL'])));
    await tx
      .update(executionSteps)
      .set({ status: 'SKIPPED' })
      .where(and(eq(executionSteps.executionId, executionId), eq(executionSteps.status, 'PENDING')));
  }

  /** In-app notification to the triggering user for completed / failed / timed-out executions. Retry-safe. */
  async notifyTerminal(tx: Tx, row: ExecutionRow): Promise<void> {
    if (row.status === 'COMPLETED') {
      await this.notifications.publish(
        {
          recipientIds: [row.triggeredBy],
          kind: 'execution.completed',
          title: `Execution completed: ${row.workflowName}`,
          body: `${row.workflowName} v${row.versionNumber} completed successfully.`,
          link: `/executions/${row.id}`,
          dedupeKey: `execution.completed:${row.id}`,
        },
        tx,
      );
    } else if (row.status === 'FAILED' || row.status === 'TIMED_OUT') {
      const verb = row.status === 'FAILED' ? 'failed' : 'timed out';
      await this.notifications.publish(
        {
          recipientIds: [row.triggeredBy],
          kind: 'execution.failed',
          title: `Execution ${verb}: ${row.workflowName}`,
          body: `${row.workflowName} v${row.versionNumber} ${verb}${row.failureReason ? `: ${row.failureReason}` : '.'}`,
          link: `/executions/${row.id}`,
          dedupeKey: `execution.failed:${row.id}`,
        },
        tx,
      );
    }
  }

  onCancellation(listener: CancellationListener): void {
    this.cancellationListeners.push(listener);
  }

  onTerminal(listener: TerminalListener): void {
    this.terminalListeners.push(listener);
  }

  /**
   * Runs after a terminal transition has committed (L4.5). A failing listener is logged and never undoes the
   * transition; listeners must therefore be backed by their own retry (Approvals' terminal-approval sweep).
   */
  async runTerminalListeners(executionId: string): Promise<void> {
    for (const listener of this.terminalListeners) {
      try {
        await listener(executionId);
      } catch (err) {
        this.logger.warn({ executionId, code: err instanceof AppError ? err.code : 'UNKNOWN' }, 'Terminal-execution listener failed; it will be retried');
      }
    }
  }

  /** Runs after the cancellation commit; a failing listener is logged, never undoes the cancellation. */
  async runCancellationListeners(executionId: string): Promise<void> {
    for (const listener of this.cancellationListeners) {
      try {
        await listener(executionId);
      } catch (err) {
        this.logger.error({ err, executionId }, 'Cancellation listener failed');
      }
    }
  }
}

/** Postgres unique_violation, whether or not the driver error is wrapped by Drizzle. */
export function isUniqueViolation(err: unknown): boolean {
  const code = (e: unknown): unknown => (e !== null && typeof e === 'object' ? (e as { code?: unknown }).code : undefined);
  const cause = err !== null && typeof err === 'object' ? (err as { cause?: unknown }).cause : undefined;
  return code(err) === '23505' || code(cause) === '23505';
}
