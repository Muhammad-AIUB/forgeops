import { Inject, Injectable, Logger, type BeforeApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { and, asc, count, desc, eq, gt, inArray, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import {
  findActivity,
  isTerminalExecutionStatus,
  hasPermission,
  type ApprovalDto,
  type ApprovalStatus,
  type listApprovalsQuerySchema,
  type Page,
  type PendingSignalDeliveryDto,
  type RiskLevel,
  type SignalDeliveryError,
  type SignalDeliveryOverviewDto,
  type SignalDeliverySummaryDto,
  type SignalRetryResultDto,
  type listSignalDeliveriesQuerySchema,
} from '@forgeops/contracts';
import type { AuthUser, RequestContext } from '../../common/auth/auth-user';
import { APP_CONFIG, type AppConfig } from '../../common/config/config';
import { DRIZZLE, type Database } from '../../common/database/database.module';
import { AppError } from '../../common/errors/app-error';
import { offsetOf, toPage } from '../../common/http/pagination';
import { AuditService } from '../audit/audit.service';
import { ExecutionService } from '../execution/execution.service';
import { IdentityDirectoryService } from '../identity/identity-directory.service';
import { NotificationsService } from '../notifications/notifications.service';
import { approvalRequests, type ApprovalRequestRow } from './approvals.schema';
import {
  classifySignalError,
  isUnrecoverableSignalError,
  nextSignalAttemptAt,
  signalAttentionReasons,
  type SignalAttentionPolicy,
} from './signal-delivery';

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

export type ListApprovalsQuery = z.output<typeof listApprovalsQuerySchema>;
export type ListSignalDeliveriesQuery = z.output<typeof listSignalDeliveriesQuerySchema>;

export type ApprovalDecision =
  | { decision: 'APPROVED'; comment?: string }
  | { decision: 'REJECTED'; reason: string };

/** A committed human decision that still has to reach the interpreter. */
interface DecisionSignal {
  approvalId: string;
  executionId: string;
  stepId: string;
  decision: 'APPROVED' | 'REJECTED';
  decidedBy: string;
  reason: string | null;
}

/** Correlation data for one claimed attempt (logs and audit only; never part of the signal payload). */
interface AttemptContext {
  workflowId: string;
  attempt: number;
  decidedAt: Date;
}

interface AttemptResult {
  outcome: SignalDeliveryOutcome;
  error: SignalDeliveryError | null;
}

export type SignalDeliveryOutcome = 'delivered' | 'not_needed' | 'failed';

export interface RedeliveryResult {
  delivered: number;
  notNeeded: number;
  failed: number;
}

/** Defaults for the redelivery scan (Control Plane Worker loop). */
export const REDELIVERY_DEFAULTS = {
  /** Leave just-decided rows to the deciding API process, which claims them right after its commit. */
  minAgeMs: 10_000,
  /** Delay after the first attempt; doubles with each further attempt (exponential backoff). */
  retryAfterMs: 10_000,
  /** Upper bound of the backoff delay, so a long Temporal outage is still retried every few minutes. */
  maxRetryDelayMs: 300_000,
  batchSize: 50,
} as const;

export type RedeliveryOptions = Partial<Record<keyof typeof REDELIVERY_DEFAULTS, number>>;

/** How long API shutdown waits for in-flight post-commit signal attempts before connections close. */
const SHUTDOWN_DELIVERY_WAIT_MS = 10_000;

/**
 * An attempt claimed this recently may still be running (connect 5 s + signal deadline 5 s, plus margin), so an
 * operator retry reports `in_progress` instead of starting a second, overlapping attempt (L4.3).
 */
export const SIGNAL_ATTEMPT_IN_FLIGHT_MS = 15_000;

const DECIDED_STATUSES = ['APPROVED', 'REJECTED'] as const;

function approvalNotFound(): AppError {
  return AppError.notFound('Approval', 'APPROVAL_NOT_FOUND');
}

const RETRY_DETAIL: Record<SignalRetryResultDto['result'], string> = {
  delivered: 'The committed decision was delivered to its execution.',
  not_needed: 'The execution no longer waits for this approval; nothing had to be delivered.',
  failed: 'The delivery attempt failed. The decision stays committed and automatic redelivery continues.',
  in_progress: 'Another delivery attempt for this decision is in progress. Check again shortly.',
  not_eligible: 'There is nothing to redeliver for this approval.',
};

const FAILED_DETAIL: Record<SignalDeliveryError, string> = {
  TEMPORAL_UNAVAILABLE:
    'The orchestration engine is unavailable. The decision stays committed and automatic redelivery continues.',
  WORKFLOW_UNAVAILABLE:
    'The execution no longer exists in the orchestration engine, so the decision cannot be delivered. The decision stays committed; manual investigation is required (docs/FAILURE_HANDLING.md).',
  EXECUTION_NOT_FOUND:
    'The execution record no longer exists, so the decision cannot be delivered. Manual investigation is required (docs/FAILURE_HANDLING.md).',
  UNKNOWN: 'The delivery attempt failed for an unexpected reason. The decision stays committed and automatic redelivery continues.',
};

const INELIGIBLE_DETAIL = {
  NOT_DECIDED: 'Only an APPROVED or REJECTED decision has a signal to deliver.',
  ALREADY_DELIVERED: 'The decision was already delivered; it is not sent again.',
} as const;

function retryResult(
  approvalId: string,
  result: SignalRetryResultDto['result'],
  fields: {
    attempts: number;
    delivered?: boolean;
    error?: SignalDeliveryError | null;
    ineligibleReason?: 'NOT_DECIDED' | 'ALREADY_DELIVERED';
  },
): SignalRetryResultDto {
  const error = fields.error ?? null;
  const ineligibleReason = fields.ineligibleReason ?? null;
  const detail = error ? FAILED_DETAIL[error] : ineligibleReason ? INELIGIBLE_DETAIL[ineligibleReason] : RETRY_DETAIL[result];
  return { approvalId, result, detail, error, ineligibleReason, attempts: fields.attempts, delivered: fields.delivered ?? false };
}

function isExpired(row: Pick<ApprovalRequestRow, 'status' | 'expiresAt'>, now = new Date()): boolean {
  return row.status === 'PENDING' && row.expiresAt.getTime() <= now.getTime();
}

/** Status as users see it: a pending request past its deadline is shown as EXPIRED. */
function effectiveStatus(row: ApprovalRequestRow, now = new Date()): ApprovalStatus {
  return isExpired(row, now) ? 'EXPIRED' : row.status;
}

/**
 * Approvals module public interface (ADR-007). Records decisions and calls Execution's public interface;
 * it never signals Temporal itself. Rules: Owners only (`execution:approve`), approver ≠ initiator
 * (ADR-009), one decision per request (row lock), no decision after expiry.
 *
 * Decision atomicity (security review L4): the approval row is the single arbiter of the outcome. A human
 * decision, the approval timeout and an execution cancel each change it only while it is PENDING, under its
 * row lock, so exactly one of them wins. The decision, its audit event, its notification and the
 * "signal still to deliver" marker commit in one transaction; the Temporal signal is sent after the commit
 * and redelivered until Execution confirms it (or reports that it is no longer needed).
 *
 * Response latency (L4.1): the HTTP response does not wait for Temporal. After the commit the deciding
 * process claims the row and starts one signal attempt in the background, as a latency optimisation only.
 * Delivery reliability rests on the committed outbox columns and the Control Plane Worker's redelivery scan,
 * never on that background attempt: if the process stops, the row stays undelivered and is redelivered.
 * Delivery is at-least-once; duplicates are harmless (see `redeliverPendingDecisions`).
 */
@Injectable()
export class ApprovalsService implements OnModuleInit, BeforeApplicationShutdown {
  private readonly logger = new Logger(ApprovalsService.name);
  /** Post-commit signal attempts started by `decide` that have not finished yet. */
  private readonly inFlightDeliveries = new Set<Promise<void>>();

  private readonly attentionPolicy: SignalAttentionPolicy;

  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    @Inject(APP_CONFIG) config: AppConfig,
    private readonly executions: ExecutionService,
    private readonly directory: IdentityDirectoryService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {
    this.attentionPolicy = {
      stuckAfterMs: config.APPROVAL_SIGNAL_STUCK_AFTER_SECONDS * 1000,
      attentionAttempts: config.APPROVAL_SIGNAL_ATTENTION_ATTEMPTS,
    };
  }

  onModuleInit(): void {
    // Approvals → Execution only: Execution tells registered listeners about cancellations.
    this.executions.onCancellation((executionId) => this.cancelPendingForExecution(executionId));
    // L4.5: a request can no longer be decided once its execution has ended (fast path; the sweep retries).
    this.executions.onTerminal((executionId) => this.cancelPendingForTerminalExecution(executionId).then(() => undefined));
  }

  /**
   * Gives in-flight post-commit signal attempts a bounded time to finish before the Temporal client and the
   * database pool close. Not needed for correctness: an attempt cut short leaves its row undelivered and the
   * Control Plane Worker redelivers it.
   */
  async beforeApplicationShutdown(): Promise<void> {
    if (this.inFlightDeliveries.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), SHUTDOWN_DELIVERY_WAIT_MS);
      timer.unref();
    });
    const outcome = await Promise.race([this.settleSignalDeliveries().then(() => 'settled' as const), timedOut]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      this.logger.warn({ inFlight: this.inFlightDeliveries.size }, 'Shutting down with approval signals in flight; they will be redelivered');
    }
  }

  /**
   * Resolves once every post-commit signal attempt started so far has finished (delivered, not needed or
   * failed). Used on shutdown and by tests, which synchronise on it instead of sleeping.
   */
  async settleSignalDeliveries(): Promise<void> {
    while (this.inFlightDeliveries.size > 0) {
      await Promise.allSettled([...this.inFlightDeliveries]);
    }
  }

  /**
   * Idempotent per executionId + stepId (safe under Temporal activity retries). Execution data is taken from
   * the Execution module (authoritative); `requestedBy` must match the execution's triggering user.
   */
  async createApprovalRequest(input: CreateApprovalRequestInput): Promise<{ approvalId: string }> {
    const context = await this.executions.getApprovalStepContext(input.executionId, input.stepId);
    if (context.triggeredBy !== input.requestedBy) {
      throw AppError.conflict('APPROVAL_REQUESTER_MISMATCH', 'requestedBy must be the execution’s triggering user.');
    }
    if (!context.step.approvalRequired) {
      throw AppError.conflict('STEP_APPROVAL_NOT_REQUIRED', `Step "${input.stepId}" does not require approval.`);
    }
    if (!(input.expiresAt instanceof Date) || Number.isNaN(input.expiresAt.getTime())) {
      throw AppError.badRequest('INVALID_EXPIRY', 'expiresAt must be a valid date.');
    }
    const activity = findActivity(context.step.activityType, context.step.activityVersion);

    return this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(approvalRequests)
        .values({
          workspaceId: context.workspaceId,
          executionId: context.executionId,
          workflowId: context.workflowId,
          workflowName: context.workflowName,
          versionNumber: context.versionNumber,
          stepId: context.step.stepId,
          stepName: context.step.name,
          activityType: context.step.activityType,
          risk: activity?.risk ?? input.risk,
          simulated: activity?.simulated ?? input.simulated,
          stepInputs: context.step.inputs,
          requestedBy: context.triggeredBy,
          expiresAt: input.expiresAt,
        })
        .onConflictDoNothing({ target: [approvalRequests.executionId, approvalRequests.stepId] })
        .returning();
      if (!created) {
        const [existing] = await tx
          .select({ id: approvalRequests.id })
          .from(approvalRequests)
          .where(and(eq(approvalRequests.executionId, input.executionId), eq(approvalRequests.stepId, input.stepId)));
        return { approvalId: existing!.id };
      }

      await this.audit.record(
        {
          workspaceId: created.workspaceId,
          actor: null,
          action: 'approval.requested',
          targetType: 'approval',
          targetId: created.id,
          metadata: { executionId: created.executionId, stepId: created.stepId, activityType: created.activityType, risk: created.risk },
        },
        tx,
      );
      // Only Owners of the execution's own workspace are asked to decide (ADR-027).
      const owners = await this.directory.listActiveUserIdsByRole(created.workspaceId, 'OWNER');
      await this.notifications.publish(
        {
          recipientIds: owners.filter((id) => id !== created.requestedBy),
          kind: 'approval.requested',
          title: `Approval requested: ${created.stepName}`,
          body: `${created.workflowName} v${created.versionNumber} is waiting for approval of step "${created.stepName}" (${created.activityType}${created.simulated ? ', simulation only' : ''}).`,
          link: `/approvals/${created.id}`,
          dedupeKey: `approval.requested:${created.id}`,
        },
        tx,
      );
      return { approvalId: created.id };
    });
  }

  /**
   * Approval timeout (ADR-007 F3): marks a still-PENDING request EXPIRED. Idempotent. Returns the request's
   * final status, which settles a race with a human decision (security review L4): if a decision committed
   * first, the request stays APPROVED / REJECTED, that status is returned, and the interpreter follows the
   * committed decision instead of timing the execution out.
   */
  async expireApproval(approvalId: string): Promise<{ status: ApprovalStatus }> {
    return this.db.transaction(async (tx) => {
      // Waits on the row lock of an in-flight decision; Postgres then re-checks `status = 'PENDING'`.
      const [row] = await tx
        .update(approvalRequests)
        .set({ status: 'EXPIRED', decidedAt: new Date(), reason: 'The approval timed out.' })
        .where(and(eq(approvalRequests.id, approvalId), eq(approvalRequests.status, 'PENDING')))
        .returning();
      if (!row) {
        const [existing] = await tx
          .select({ status: approvalRequests.status })
          .from(approvalRequests)
          .where(eq(approvalRequests.id, approvalId));
        if (!existing) throw approvalNotFound();
        return { status: existing.status };
      }
      await this.audit.record(
        {
          workspaceId: row.workspaceId,
          actor: null,
          action: 'approval.expired',
          targetType: 'approval',
          targetId: row.id,
          outcome: 'failure',
          severity: 'warning',
          metadata: { executionId: row.executionId, stepId: row.stepId },
        },
        tx,
      );
      return { status: 'EXPIRED' as const };
    });
  }

  /** Marks pending requests CANCELLED when their execution is cancelled. Idempotent. */
  async cancelPendingForExecution(executionId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const rows = await tx
        .update(approvalRequests)
        .set({ status: 'CANCELLED', decidedAt: new Date(), reason: 'The execution was cancelled.' })
        .where(and(eq(approvalRequests.executionId, executionId), eq(approvalRequests.status, 'PENDING')))
        .returning({ id: approvalRequests.id, stepId: approvalRequests.stepId, workspaceId: approvalRequests.workspaceId });
      for (const row of rows) {
        await this.audit.record(
          {
            workspaceId: row.workspaceId,
            actor: null,
            action: 'approval.cancelled',
            targetType: 'approval',
            targetId: row.id,
            metadata: { executionId, stepId: row.stepId, previousStatus: 'PENDING', newStatus: 'CANCELLED', reasonCode: 'EXECUTION_CANCELLED' },
          },
          tx,
        );
      }
    });
  }

  /**
   * L4.5: marks the still-PENDING requests of an execution that has already ended CANCELLED, so a request that
   * can no longer be decided is not shown as pending. Approvals owns this write; Execution only says the
   * execution is terminal (its public interface). Only PENDING rows of this execution change, by one
   * conditional UPDATE: APPROVED / REJECTED / EXPIRED rows and other executions' rows are never touched, and a
   * repeat is a no-op (no second audit event). Concurrency: the UPDATE waits on the row lock of an in-flight
   * decision or expiry and then re-checks `status = 'PENDING'`, so exactly one of them takes effect; a decision
   * that comes later fails its execution check (409) or sees CANCELLED (409 APPROVAL_ALREADY_DECIDED).
   * Called after the execution's terminal commit and by the periodic sweep, which retries any miss.
   */
  async cancelPendingForTerminalExecution(executionId: string): Promise<number> {
    const executionStatus = await this.executions.getStatus(executionId);
    if (executionStatus === null || !isTerminalExecutionStatus(executionStatus)) return 0;
    const reason = `The execution ended (${executionStatus}) before a decision was made.`;
    const cancelled = await this.db.transaction(async (tx) => {
      const rows = await tx
        .update(approvalRequests)
        .set({ status: 'CANCELLED', decidedAt: new Date(), reason })
        .where(and(eq(approvalRequests.executionId, executionId), eq(approvalRequests.status, 'PENDING')))
        .returning({ id: approvalRequests.id, stepId: approvalRequests.stepId, workspaceId: approvalRequests.workspaceId });
      for (const row of rows) {
        await this.audit.record(
          {
            workspaceId: row.workspaceId,
            actor: null,
            action: 'approval.cancelled',
            targetType: 'approval',
            targetId: row.id,
            metadata: {
              executionId,
              stepId: row.stepId,
              previousStatus: 'PENDING',
              newStatus: 'CANCELLED',
              reasonCode: 'EXECUTION_TERMINAL',
              executionStatus,
            },
          },
          tx,
        );
      }
      return rows;
    });
    for (const row of cancelled) {
      this.logger.log(
        { event: 'approval.invalidated', approvalId: row.id, executionId, stepId: row.stepId, reasonCode: 'EXECUTION_TERMINAL', executionStatus },
        'Pending approval cancelled: its execution has ended',
      );
    }
    return cancelled.length;
  }

  /**
   * Durable retry of `cancelPendingForTerminalExecution` (L4.5), run on the Control Plane Worker tick. The work
   * is derived from committed state (a PENDING request whose execution is terminal), so a cleanup that failed
   * after the execution's commit, or never ran because the process stopped, is found and done here.
   */
  async cancelPendingForTerminalExecutions(options: { scanLimit?: number } = {}): Promise<number> {
    const pending = await this.db
      .selectDistinct({ executionId: approvalRequests.executionId })
      .from(approvalRequests)
      .where(eq(approvalRequests.status, 'PENDING'))
      .limit(options.scanLimit ?? 200);
    if (pending.length === 0) return 0;
    const statuses = await this.executions.getStatuses(pending.map((p) => p.executionId));
    let total = 0;
    for (const { executionId } of pending) {
      const status = statuses.get(executionId);
      if (status && isTerminalExecutionStatus(status)) total += await this.cancelPendingForTerminalExecution(executionId);
    }
    return total;
  }

  /**
   * The committed decision for an approval request, read from the Approvals module's own records.
   * The Control Plane Worker uses it to verify a Temporal approval signal before a gated step runs, so a
   * signal alone (forged, or delivered before the decision committed) can never release a step.
   */
  async getRecordedDecision(approvalId: string): Promise<{
    workspaceId: string;
    executionId: string;
    stepId: string;
    status: ApprovalStatus;
    requestedBy: string;
    decidedBy: string | null;
  } | null> {
    const [row] = await this.db
      .select({
        workspaceId: approvalRequests.workspaceId,
        executionId: approvalRequests.executionId,
        stepId: approvalRequests.stepId,
        status: approvalRequests.status,
        requestedBy: approvalRequests.requestedBy,
        decidedBy: approvalRequests.decidedBy,
      })
      .from(approvalRequests)
      .where(eq(approvalRequests.id, approvalId))
      .limit(1);
    return row ?? null;
  }

  /** Number of approvals still awaiting a decision (Dashboard). */
  async countPending(workspaceId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(approvalRequests)
      .where(and(eq(approvalRequests.workspaceId, workspaceId), eq(approvalRequests.status, 'PENDING'), gt(approvalRequests.expiresAt, new Date())));
    return row?.n ?? 0;
  }

  // ---------------------------------------------------------------- API

  async list(query: ListApprovalsQuery, user: AuthUser): Promise<Page<ApprovalDto>> {
    const now = new Date();
    const conditions: SQL[] = [eq(approvalRequests.workspaceId, user.workspaceId)];
    if (query.status === 'PENDING') {
      conditions.push(and(eq(approvalRequests.status, 'PENDING'), gt(approvalRequests.expiresAt, now))!);
    } else if (query.status === 'EXPIRED') {
      conditions.push(
        or(eq(approvalRequests.status, 'EXPIRED'), and(eq(approvalRequests.status, 'PENDING'), lte(approvalRequests.expiresAt, now)))!,
      );
    } else if (query.status) {
      conditions.push(eq(approvalRequests.status, query.status));
    }
    if (query.executionId) conditions.push(eq(approvalRequests.executionId, query.executionId));
    const where = and(...conditions);
    const pendingFirst = sql`case when ${approvalRequests.status} = 'PENDING' and ${approvalRequests.expiresAt} > ${now} then 0 else 1 end`;

    const [rows, totals] = await Promise.all([
      this.db
        .select()
        .from(approvalRequests)
        .where(where)
        .orderBy(pendingFirst, desc(approvalRequests.requestedAt), desc(approvalRequests.id))
        .limit(query.pageSize)
        .offset(offsetOf(query.page, query.pageSize)),
      this.db.select({ total: count() }).from(approvalRequests).where(where),
    ]);
    return toPage(await this.toDtos(rows, user), totals[0]?.total ?? 0, query.page, query.pageSize);
  }

  /** Another workspace's approval is reported exactly like a missing one (ADR-027). */
  async get(approvalId: string, user: AuthUser): Promise<ApprovalDto> {
    const [row] = await this.db
      .select()
      .from(approvalRequests)
      .where(and(eq(approvalRequests.id, approvalId), eq(approvalRequests.workspaceId, user.workspaceId)))
      .limit(1);
    if (!row) throw approvalNotFound();
    return (await this.toDtos([row], user))[0]!;
  }

  /**
   * Records one decision (security review L4). One transaction on one connection:
   *   1. lock the approval row (SELECT … FOR UPDATE): concurrent decisions, the timeout and a cancel queue here;
   *   2. check approver ≠ initiator, PENDING and not expired;
   *   3. lock the execution row through Execution's interface and check that it waits for this approval;
   *   4. write the decision (conditional on PENDING), its audit event, the requester's notification and the
   *      undelivered-signal marker, then commit.
   * Any failure before the commit rolls all of it back. After the commit the decision is final and the
   * response is returned without waiting for Temporal (L4.1): one signal attempt starts in the background
   * and, if it fails or never runs (process stopped), the Control Plane Worker redelivers the signal
   * (`redeliverPendingDecisions`). A signal failure never loses a committed decision, turns it into an error
   * response or delays the response.
   */
  async decide(approvalId: string, decision: ApprovalDecision, user: AuthUser, ctx: RequestContext): Promise<ApprovalDto> {
    if (!hasPermission(user.role, 'execution:approve')) throw AppError.forbidden();
    let committed: { signal: DecisionSignal; workflowId: string; decidedAt: Date };
    try {
      committed = await this.db.transaction(async (tx) => {
        // Another workspace's approval is not found (ADR-027): an Owner decides only their own workspace's requests.
        const [row] = await tx
          .select()
          .from(approvalRequests)
          .where(and(eq(approvalRequests.id, approvalId), eq(approvalRequests.workspaceId, user.workspaceId)))
          .for('update');
        if (!row) throw approvalNotFound();
        if (row.requestedBy === user.id) {
          throw AppError.forbidden('You started this execution; another Owner must decide this approval.', 'SELF_APPROVAL_FORBIDDEN');
        }
        if (row.status !== 'PENDING') {
          throw AppError.conflict('APPROVAL_ALREADY_DECIDED', `This approval is no longer pending (${row.status}).`, { status: row.status });
        }
        if (isExpired(row)) throw AppError.conflict('APPROVAL_EXPIRED', 'This approval has expired.');

        // Lock order is always approval row → execution row (nothing locks them the other way round).
        await this.executions.assertAwaitingApproval(tx, { executionId: row.executionId, approvalId: row.id, stepId: row.stepId });

        const reason = decision.decision === 'REJECTED' ? decision.reason : null;
        const comment = decision.decision === 'APPROVED' ? (decision.comment ?? null) : null;
        const decidedAt = new Date();
        const [updated] = await tx
          .update(approvalRequests)
          .set({ status: decision.decision, decidedBy: user.id, decidedAt, reason, comment, signalDeliveredAt: null })
          .where(and(eq(approvalRequests.id, row.id), eq(approvalRequests.status, 'PENDING')))
          .returning({ id: approvalRequests.id });
        // Cannot happen while the row lock is held; kept so a decision can never overwrite a final status.
        if (!updated) throw AppError.conflict('APPROVAL_ALREADY_DECIDED', 'This approval is no longer pending.');

        const approved = decision.decision === 'APPROVED';
        await this.audit.record(
          {
            workspaceId: row.workspaceId,
            actor: ctx.actor,
            action: approved ? 'approval.approved' : 'approval.rejected',
            targetType: 'approval',
            targetId: row.id,
            severity: 'info',
            requestId: ctx.requestId,
            metadata: { executionId: row.executionId, stepId: row.stepId, activityType: row.activityType, reason, comment },
          },
          tx,
        );
        await this.notifications.publish(
          {
            recipientIds: [row.requestedBy],
            kind: approved ? 'approval.approved' : 'approval.rejected',
            title: `Approval ${approved ? 'granted' : 'rejected'}: ${row.stepName}`,
            body: approved
              ? `${user.displayName} approved step "${row.stepName}" of ${row.workflowName} v${row.versionNumber}.`
              : `${user.displayName} rejected step "${row.stepName}" of ${row.workflowName} v${row.versionNumber}: ${reason}`,
            link: `/executions/${row.executionId}`,
            dedupeKey: `${approved ? 'approval.approved' : 'approval.rejected'}:${row.id}`,
          },
          tx,
        );
        return {
          signal: {
            approvalId: row.id,
            executionId: row.executionId,
            stepId: row.stepId,
            decision: decision.decision,
            decidedBy: user.id,
            reason,
          },
          workflowId: row.workflowId,
          decidedAt,
        };
      });
    } catch (err) {
      if (err instanceof AppError && err.code === 'SELF_APPROVAL_FORBIDDEN') {
        await this.audit.record({
          workspaceId: user.workspaceId,
          actor: ctx.actor,
          action: decision.decision === 'APPROVED' ? 'approval.approved' : 'approval.rejected',
          targetType: 'approval',
          targetId: approvalId,
          outcome: 'denied',
          severity: 'security',
          requestId: ctx.requestId,
          metadata: { rule: 'self-approval forbidden (ADR-009)' },
        });
      }
      throw err;
    }
    this.startPostCommitDelivery(committed.signal, { workflowId: committed.workflowId, decidedAt: committed.decidedAt });
    return this.get(approvalId, user);
  }

  /**
   * Redelivers committed decisions whose signal has not been confirmed (the post-commit attempt failed, or the
   * process stopped before or during it). Run periodically by the Control Plane Worker.
   *
   * Claim, then deliver (L4.1): one UPDATE atomically claims a batch of due rows (`FOR UPDATE SKIP LOCKED`),
   * counting the attempt and stamping `signal_last_attempt_at`. A concurrent scan (a second worker, or the
   * deciding API process) skips rows another claimer has locked and, once that claim has committed, finds them
   * not yet due, so one row is not attempted twice at the same time. A row becomes due again only after an
   * exponential backoff (`retryAfterMs` doubling per attempt, capped at `maxRetryDelayMs`); a claimer that
   * crashes therefore delays the row but never loses it. `signal_delivered_at` is set only after Execution
   * confirmed the signal (or that it is no longer needed). Delivery is at-least-once: a crash between the
   * signal and that marker causes one more signal, which is harmless (the interpreter keeps one decision per
   * step and verifies it against the committed record).
   */
  async redeliverPendingDecisions(options: RedeliveryOptions = {}): Promise<RedeliveryResult> {
    const { minAgeMs, retryAfterMs, maxRetryDelayMs, batchSize } = { ...REDELIVERY_DEFAULTS, ...options };
    const now = new Date();
    // Backoff: due when the last attempt is at least retryAfterMs · 2^(attempts − 1) old, capped at
    // maxRetryDelayMs (the exponent is capped so the value stays finite).
    const backoffElapsed = sql`${approvalRequests.signalLastAttemptAt} <= ${now.toISOString()}::timestamptz - least(
      ${retryAfterMs}::float8 * power(2, greatest(least(${approvalRequests.signalAttempts}, 20) - 1, 0)),
      ${maxRetryDelayMs}::float8
    ) * interval '1 millisecond'`;
    const due = this.db
      .select({ id: approvalRequests.id })
      .from(approvalRequests)
      .where(
        and(
          inArray(approvalRequests.status, ['APPROVED', 'REJECTED']),
          isNull(approvalRequests.signalDeliveredAt),
          lte(approvalRequests.decidedAt, new Date(now.getTime() - minAgeMs)),
          or(isNull(approvalRequests.signalLastAttemptAt), backoffElapsed),
        ),
      )
      .orderBy(asc(approvalRequests.decidedAt))
      .limit(batchSize)
      .for('update', { skipLocked: true });
    const claimed = await this.db
      .update(approvalRequests)
      .set({ signalAttempts: sql`${approvalRequests.signalAttempts} + 1`, signalLastAttemptAt: now })
      .where(and(inArray(approvalRequests.id, due), isNull(approvalRequests.signalDeliveredAt)))
      .returning({
        approvalId: approvalRequests.id,
        executionId: approvalRequests.executionId,
        stepId: approvalRequests.stepId,
        status: approvalRequests.status,
        decidedBy: approvalRequests.decidedBy,
        decidedAt: approvalRequests.decidedAt,
        reason: approvalRequests.reason,
        workflowId: approvalRequests.workflowId,
        attempt: approvalRequests.signalAttempts,
      });
    claimed.sort((a, b) => (a.decidedAt?.getTime() ?? 0) - (b.decidedAt?.getTime() ?? 0));

    const result: RedeliveryResult = { delivered: 0, notNeeded: 0, failed: 0 };
    for (const row of claimed) {
      if (!row.decidedBy || !row.decidedAt) continue; // excluded by approval_requests_decided_by_check
      const { outcome } = await this.deliverClaimedSignal(
        {
          approvalId: row.approvalId,
          executionId: row.executionId,
          stepId: row.stepId,
          decision: row.status as 'APPROVED' | 'REJECTED',
          decidedBy: row.decidedBy,
          reason: row.reason,
        },
        { workflowId: row.workflowId, attempt: row.attempt, decidedAt: row.decidedAt },
      );
      if (outcome === 'delivered') result.delivered++;
      else if (outcome === 'not_needed') result.notNeeded++;
      else result.failed++;
    }
    return result;
  }

  // ---------------------------------------------------------------- signal delivery observability (L4.3)

  /**
   * Aggregate state of undelivered decision signals: counts per attention reason and the oldest age.
   * Derived from the outbox columns in one query on the partial index of undelivered decisions.
   */
  /**
   * With `workspaceId`, only that workspace's decisions are counted (ADR-027): every HTTP caller, system health
   * included, passes one. Without it this is the platform-wide summary, for the Control Plane Worker only.
   */
  async getSignalDeliverySummary(now = new Date(), workspaceId?: string): Promise<SignalDeliverySummaryDto> {
    const { stuckAfterMs, attentionAttempts } = this.attentionPolicy;
    const stuckBefore = new Date(now.getTime() - stuckAfterMs).toISOString();
    const stuck = sql`${approvalRequests.decidedAt} <= ${stuckBefore}::timestamptz`;
    const repeated = sql`${approvalRequests.signalAttempts} >= ${attentionAttempts}`;
    const unavailable = sql`${approvalRequests.signalLastError} in ('WORKFLOW_UNAVAILABLE', 'EXECUTION_NOT_FOUND')`;
    const [row] = await this.db
      .select({
        pending: sql<number>`count(*)::int`,
        attention: sql<number>`(count(*) filter (where ${stuck} or ${repeated} or ${unavailable}))::int`,
        stuck: sql<number>`(count(*) filter (where ${stuck}))::int`,
        repeatedFailures: sql<number>`(count(*) filter (where ${repeated}))::int`,
        workflowUnavailable: sql<number>`(count(*) filter (where ${unavailable}))::int`,
        oldest: sql<string | null>`min(${approvalRequests.decidedAt})`,
        maxAttempts: sql<number>`coalesce(max(${approvalRequests.signalAttempts}), 0)::int`,
      })
      .from(approvalRequests)
      .where(workspaceId ? and(this.undeliveredDecisions(), eq(approvalRequests.workspaceId, workspaceId)) : this.undeliveredDecisions());
    const oldest = row?.oldest ? new Date(row.oldest) : null;
    return {
      pending: row?.pending ?? 0,
      attention: row?.attention ?? 0,
      stuck: row?.stuck ?? 0,
      repeatedFailures: row?.repeatedFailures ?? 0,
      workflowUnavailable: row?.workflowUnavailable ?? 0,
      oldestPendingAgeSeconds: oldest ? Math.max(0, Math.floor((now.getTime() - oldest.getTime()) / 1000)) : null,
      maxAttempts: row?.maxAttempts ?? 0,
      thresholds: { stuckAfterSeconds: stuckAfterMs / 1000, attentionAttempts },
      checkedAt: now.toISOString(),
    };
  }

  /** Undelivered decision signals, oldest first, with the summary. Optionally only those needing attention. */
  async listSignalDeliveries(workspaceId: string, query: ListSignalDeliveriesQuery): Promise<SignalDeliveryOverviewDto> {
    const now = new Date();
    const conditions: SQL[] = [this.undeliveredDecisions(), eq(approvalRequests.workspaceId, workspaceId)];
    if (query.attention === 'true') {
      const stuckBefore = new Date(now.getTime() - this.attentionPolicy.stuckAfterMs).toISOString();
      conditions.push(sql`(${approvalRequests.decidedAt} <= ${stuckBefore}::timestamptz
        or ${approvalRequests.signalAttempts} >= ${this.attentionPolicy.attentionAttempts}
        or ${approvalRequests.signalLastError} in ('WORKFLOW_UNAVAILABLE', 'EXECUTION_NOT_FOUND'))`);
    }
    const where = and(...conditions);
    const [rows, totals, summary] = await Promise.all([
      this.db
        .select()
        .from(approvalRequests)
        .where(where)
        .orderBy(asc(approvalRequests.decidedAt), asc(approvalRequests.id))
        .limit(query.pageSize)
        .offset(offsetOf(query.page, query.pageSize)),
      this.db.select({ total: count() }).from(approvalRequests).where(where),
      this.getSignalDeliverySummary(now, workspaceId),
    ]);
    return { ...toPage(rows.map((r) => this.toPendingDelivery(r, now)), totals[0]?.total ?? 0, query.page, query.pageSize), summary };
  }

  /**
   * Operator recovery (L4.3): one immediate delivery attempt for a decision that is already committed.
   * It never changes the decision: only the outbox columns are written, and only for an APPROVED / REJECTED
   * row whose signal is still undelivered. The row is claimed exactly like a redelivery scan claims it
   * (row lock, attempt counted, timestamp set), so it cannot overlap a scan or another operator retry:
   *   - row locked by another claimer, or an attempt claimed within the last 15 s → `in_progress`;
   *   - not decided (PENDING / EXPIRED / CANCELLED) or already delivered → `not_eligible`;
   *   - otherwise one attempt runs now and its real result is returned (`delivered`, `not_needed`, `failed`).
   * A failed attempt leaves the row undelivered; automatic redelivery continues. Every request is audited.
   */
  async retrySignalDelivery(approvalId: string, user: AuthUser, ctx: RequestContext): Promise<SignalRetryResultDto> {
    if (!hasPermission(user.role, 'execution:approve')) throw AppError.forbidden();
    const now = new Date();
    const auditBase = { workspaceId: user.workspaceId, actor: ctx.actor, targetType: 'approval', targetId: approvalId, requestId: ctx.requestId };
    const inWorkspace = and(eq(approvalRequests.id, approvalId), eq(approvalRequests.workspaceId, user.workspaceId));

    type Claim =
      | { kind: 'claimed'; signal: DecisionSignal; context: AttemptContext; previousError: SignalDeliveryError | null }
      | { kind: 'done'; result: SignalRetryResultDto };
    const claim = await this.db.transaction(async (tx): Promise<Claim> => {
      // Another workspace's approval is not found (ADR-027).
      const [row] = await tx.select().from(approvalRequests).where(inWorkspace).for('update', { skipLocked: true });
      const finish = async (
        result: SignalRetryResultDto,
        metadata: Record<string, unknown>,
      ): Promise<Claim> => {
        await this.audit.record(
          { ...auditBase, action: 'approval.signal_retry_requested', outcome: 'failure', severity: 'info', metadata: { result: result.result, ...metadata } },
          tx,
        );
        return { kind: 'done', result };
      };
      if (!row) {
        const [exists] = await tx.select({ attempts: approvalRequests.signalAttempts }).from(approvalRequests).where(inWorkspace);
        if (!exists) throw approvalNotFound();
        return finish(retryResult(approvalId, 'in_progress', { attempts: exists.attempts }), { lockedBy: 'another claimer' });
      }
      const base = { attempts: row.signalAttempts, delivered: row.signalDeliveredAt !== null };
      const meta = { executionId: row.executionId, stepId: row.stepId, status: row.status };
      if (row.status !== 'APPROVED' && row.status !== 'REJECTED') {
        return finish(retryResult(approvalId, 'not_eligible', { ...base, ineligibleReason: 'NOT_DECIDED' }), meta);
      }
      if (row.signalDeliveredAt !== null) {
        return finish(retryResult(approvalId, 'not_eligible', { ...base, ineligibleReason: 'ALREADY_DELIVERED' }), meta);
      }
      if (row.signalLastAttemptAt !== null && now.getTime() - row.signalLastAttemptAt.getTime() < SIGNAL_ATTEMPT_IN_FLIGHT_MS) {
        return finish(retryResult(approvalId, 'in_progress', base), { ...meta, lastAttemptAt: row.signalLastAttemptAt.toISOString() });
      }
      if (!row.decidedBy || !row.decidedAt) throw approvalNotFound(); // excluded by approval_requests_decided_by_check

      const [claimed] = await tx
        .update(approvalRequests)
        .set({ signalAttempts: sql`${approvalRequests.signalAttempts} + 1`, signalLastAttemptAt: now })
        .where(
          and(
            eq(approvalRequests.id, row.id),
            inArray(approvalRequests.status, [...DECIDED_STATUSES]),
            isNull(approvalRequests.signalDeliveredAt),
          ),
        )
        .returning({ attempt: approvalRequests.signalAttempts });
      if (!claimed) throw approvalNotFound(); // cannot happen while the row lock is held
      await this.audit.record(
        {
          ...auditBase,
          action: 'approval.signal_retry_requested',
          metadata: { result: 'attempting', ...meta, attempt: claimed.attempt, previousError: row.signalLastError },
        },
        tx,
      );
      return {
        kind: 'claimed',
        signal: {
          approvalId: row.id,
          executionId: row.executionId,
          stepId: row.stepId,
          decision: row.status,
          decidedBy: row.decidedBy,
          reason: row.reason,
        },
        context: { workflowId: row.workflowId, attempt: claimed.attempt, decidedAt: row.decidedAt },
        previousError: row.signalLastError,
      };
    });
    if (claim.kind === 'done') return claim.result;

    const { outcome, error } = await this.deliverClaimedSignal(claim.signal, claim.context);
    const [after] = await this.db
      .select({ delivered: sql<boolean>`${approvalRequests.signalDeliveredAt} is not null` })
      .from(approvalRequests)
      .where(eq(approvalRequests.id, approvalId));
    const result =
      outcome === 'failed'
        ? retryResult(approvalId, 'failed', { attempts: claim.context.attempt, delivered: false, error })
        : retryResult(approvalId, outcome, { attempts: claim.context.attempt, delivered: after?.delivered ?? false });
    await this.audit.record({
      ...auditBase,
      action: 'approval.signal_retry_completed',
      outcome: outcome === 'failed' ? 'failure' : 'success',
      severity: outcome === 'failed' ? 'warning' : 'info',
      metadata: { result: result.result, executionId: claim.signal.executionId, stepId: claim.signal.stepId, attempt: claim.context.attempt, error },
    });
    return result;
  }

  /** Committed human decisions whose signal is not confirmed yet (matches the partial index). */
  private undeliveredDecisions(): SQL {
    return and(inArray(approvalRequests.status, [...DECIDED_STATUSES]), isNull(approvalRequests.signalDeliveredAt))!;
  }

  // ---------------------------------------------------------------- helpers

  /**
   * Starts the post-commit signal attempt without making the HTTP response wait for it (L4.1). The promise is
   * tracked (shutdown drains it, tests await it) and never rejects. It is only a fast path: the committed row
   * stays undelivered until an attempt succeeds, so the redelivery scan covers every way this one can fail.
   */
  private startPostCommitDelivery(signal: DecisionSignal, context: Omit<AttemptContext, 'attempt'>): void {
    const attempt = this.attemptPostCommitDelivery(signal, context).catch((err: unknown) => {
      this.logger.warn(
        {
          event: 'approval_signal.post_commit_failed',
          approvalId: signal.approvalId,
          executionId: signal.executionId,
          code: err instanceof AppError ? err.code : 'UNKNOWN',
        },
        'Post-commit approval signal attempt failed; it will be redelivered',
      );
    });
    this.inFlightDeliveries.add(attempt);
    void attempt.finally(() => this.inFlightDeliveries.delete(attempt));
  }

  private async attemptPostCommitDelivery(signal: DecisionSignal, context: Omit<AttemptContext, 'attempt'>): Promise<void> {
    // Claim only a never-attempted row: if a redelivery scan claimed it first, that scan owns the attempt.
    const [claimed] = await this.db
      .update(approvalRequests)
      .set({ signalAttempts: sql`${approvalRequests.signalAttempts} + 1`, signalLastAttemptAt: new Date() })
      .where(
        and(
          eq(approvalRequests.id, signal.approvalId),
          isNull(approvalRequests.signalDeliveredAt),
          isNull(approvalRequests.signalLastAttemptAt),
        ),
      )
      .returning({ attempt: approvalRequests.signalAttempts });
    if (!claimed) return;
    await this.deliverClaimedSignal(signal, { ...context, attempt: claimed.attempt });
  }

  /**
   * One delivery attempt for a committed decision whose row the caller has already claimed (attempt counted).
   * Never throws: the decision is final, so a failure is recorded (stable code only) and left for redelivery.
   * The delivered marker is written only after Execution confirmed the outcome, and only while it is still NULL.
   * The signal payload is built field by field, so correlation data never reaches Temporal.
   */
  private async deliverClaimedSignal(signal: DecisionSignal, context: AttemptContext): Promise<AttemptResult> {
    const fields = {
      approvalId: signal.approvalId,
      executionId: signal.executionId,
      workflowId: context.workflowId,
      stepId: signal.stepId,
      attempt: context.attempt,
    };
    let outcome: SignalDeliveryOutcome;
    try {
      const result = await this.executions.deliverApprovalDecision({
        approvalId: signal.approvalId,
        executionId: signal.executionId,
        stepId: signal.stepId,
        decision: signal.decision,
        decidedBy: signal.decidedBy,
        reason: signal.reason,
      });
      outcome = result === 'signalled' ? 'delivered' : 'not_needed';
    } catch (err) {
      const error = classifySignalError(err);
      await this.recordSignalFailure(signal, context, error);
      if (isUnrecoverableSignalError(error)) {
        this.logger.error(
          { event: 'approval_signal.workflow_unavailable', ...fields, error },
          'Approval decision is committed but its execution can no longer receive it; operator attention required',
        );
      } else {
        this.logger.warn(
          { event: 'approval_signal.delivery_failed', ...fields, error },
          'Approval decision is committed but its signal failed; it will be redelivered',
        );
      }
      return { outcome: 'failed', error };
    }
    try {
      await this.db
        .update(approvalRequests)
        .set({ signalDeliveredAt: new Date() })
        .where(and(eq(approvalRequests.id, signal.approvalId), isNull(approvalRequests.signalDeliveredAt)));
    } catch (err) {
      // The marker stays NULL, so redelivery sends the (harmless) signal again.
      this.logger.warn(
        { event: 'approval_signal.marker_failed', ...fields, code: err instanceof AppError ? err.code : 'UNKNOWN' },
        'Could not record approval signal delivery',
      );
      return { outcome, error: null };
    }
    this.logger.log(
      { event: 'approval_signal.delivered', ...fields, outcome, sinceDecisionMs: Date.now() - context.decidedAt.getTime() },
      outcome === 'delivered' ? 'Approval decision signal delivered' : 'Approval decision signal no longer needed',
    );
    return { outcome, error: null };
  }

  /**
   * Stores the stable error code of a failed attempt. When a row's error first becomes unrecoverable
   * (workflow or execution gone), an audit event is written in the same transaction, so the condition is
   * recorded once per change, not on every 5-minute retry. Best effort: a failure here is only logged.
   */
  private async recordSignalFailure(signal: DecisionSignal, context: AttemptContext, error: SignalDeliveryError): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        const [changed] = await tx
          .update(approvalRequests)
          .set({ signalLastError: error })
          .where(
            and(
              eq(approvalRequests.id, signal.approvalId),
              isNull(approvalRequests.signalDeliveredAt),
              or(isNull(approvalRequests.signalLastError), ne(approvalRequests.signalLastError, error)),
            ),
          )
          .returning({ id: approvalRequests.id, workspaceId: approvalRequests.workspaceId });
        if (changed && isUnrecoverableSignalError(error)) {
          await this.audit.record(
            {
              workspaceId: changed.workspaceId,
              actor: null,
              action: 'approval.signal_undeliverable',
              targetType: 'approval',
              targetId: signal.approvalId,
              outcome: 'failure',
              severity: 'warning',
              metadata: { executionId: signal.executionId, stepId: signal.stepId, decision: signal.decision, attempt: context.attempt, error },
            },
            tx,
          );
        }
      });
    } catch (err) {
      this.logger.warn(
        { event: 'approval_signal.error_not_recorded', approvalId: signal.approvalId, code: err instanceof AppError ? err.code : 'UNKNOWN' },
        'Could not record the approval signal failure',
      );
    }
  }

  private toPendingDelivery(row: ApprovalRequestRow, now: Date): PendingSignalDeliveryDto {
    const decidedAt = row.decidedAt ?? row.requestedAt;
    const state = { decidedAt, attempts: row.signalAttempts, lastError: row.signalLastError };
    return {
      approvalId: row.id,
      executionId: row.executionId,
      workflowId: row.workflowId,
      workflowName: row.workflowName,
      stepId: row.stepId,
      stepName: row.stepName,
      decision: row.status as 'APPROVED' | 'REJECTED',
      decidedAt: decidedAt.toISOString(),
      ageSeconds: Math.max(0, Math.floor((now.getTime() - decidedAt.getTime()) / 1000)),
      attempts: row.signalAttempts,
      lastAttemptAt: row.signalLastAttemptAt?.toISOString() ?? null,
      nextAttemptAt: nextSignalAttemptAt(
        { decidedAt, attempts: row.signalAttempts, lastAttemptAt: row.signalLastAttemptAt },
        REDELIVERY_DEFAULTS,
      ).toISOString(),
      lastError: row.signalLastError,
      attention: signalAttentionReasons(state, this.attentionPolicy, now),
    };
  }

  private async toDtos(rows: ApprovalRequestRow[], user: AuthUser): Promise<ApprovalDto[]> {
    const now = new Date();
    const names = await this.directory.getUserSummaries(rows.flatMap((r) => (r.decidedBy ? [r.requestedBy, r.decidedBy] : [r.requestedBy])));
    return rows.map((r) => {
      const status = effectiveStatus(r, now);
      const cannotDecideReason = !hasPermission(user.role, 'execution:approve')
        ? 'Only Owners can approve or reject.'
        : r.requestedBy === user.id
          ? 'You started this execution; another Owner must decide.'
          : status === 'EXPIRED'
            ? 'This approval has expired.'
            : status !== 'PENDING'
              ? `This approval is ${status.toLowerCase()}.`
              : null;
      return {
        id: r.id,
        executionId: r.executionId,
        workflowId: r.workflowId,
        workflowName: r.workflowName,
        versionNumber: r.versionNumber,
        stepId: r.stepId,
        stepName: r.stepName,
        activityType: r.activityType,
        risk: r.risk,
        simulated: r.simulated,
        stepInputs: r.stepInputs,
        requestedBy: r.requestedBy,
        requestedByName: names.get(r.requestedBy)?.displayName ?? 'Unknown user',
        status,
        requestedAt: r.requestedAt.toISOString(),
        expiresAt: r.expiresAt.toISOString(),
        decidedBy: r.decidedBy,
        decidedByName: r.decidedBy ? (names.get(r.decidedBy)?.displayName ?? 'Unknown user') : null,
        decidedAt: r.decidedAt?.toISOString() ?? null,
        reason: r.reason,
        canDecide: cannotDecideReason === null,
        cannotDecideReason,
      };
    });
  }
}
