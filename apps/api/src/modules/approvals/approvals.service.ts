import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import {
  findActivity,
  hasPermission,
  type ApprovalDto,
  type ApprovalStatus,
  type listApprovalsQuerySchema,
  type Page,
  type RiskLevel,
} from '@forgeops/contracts';
import type { AuthUser, RequestContext } from '../../common/auth/auth-user';
import { DRIZZLE, type Database } from '../../common/database/database.module';
import { AppError } from '../../common/errors/app-error';
import { offsetOf, toPage } from '../../common/http/pagination';
import { AuditService } from '../audit/audit.service';
import { ExecutionService } from '../execution/execution.service';
import { IdentityDirectoryService } from '../identity/identity-directory.service';
import { NotificationsService } from '../notifications/notifications.service';
import { approvalRequests, type ApprovalRequestRow } from './approvals.schema';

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

export type SignalDeliveryOutcome = 'delivered' | 'not_needed' | 'failed';

export interface RedeliveryResult {
  delivered: number;
  notNeeded: number;
  failed: number;
}

/** Defaults for the redelivery scan (Control Plane Worker loop). */
export const REDELIVERY_DEFAULTS = {
  /** Leave just-decided rows to the request that is still delivering them. */
  minAgeMs: 10_000,
  /** Wait at least this long after a failed attempt. */
  retryAfterMs: 10_000,
  batchSize: 50,
} as const;

function approvalNotFound(): AppError {
  return AppError.notFound('Approval', 'APPROVAL_NOT_FOUND');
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
 */
@Injectable()
export class ApprovalsService implements OnModuleInit {
  private readonly logger = new Logger(ApprovalsService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly executions: ExecutionService,
    private readonly directory: IdentityDirectoryService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    // Approvals → Execution only: Execution tells registered listeners about cancellations.
    this.executions.onCancellation((executionId) => this.cancelPendingForExecution(executionId));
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
          actor: null,
          action: 'approval.requested',
          targetType: 'approval',
          targetId: created.id,
          metadata: { executionId: created.executionId, stepId: created.stepId, activityType: created.activityType, risk: created.risk },
        },
        tx,
      );
      const owners = await this.directory.listActiveUserIdsByRole('OWNER');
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
        .returning({ id: approvalRequests.id, stepId: approvalRequests.stepId });
      for (const row of rows) {
        await this.audit.record(
          { actor: null, action: 'approval.cancelled', targetType: 'approval', targetId: row.id, metadata: { executionId, stepId: row.stepId } },
          tx,
        );
      }
    });
  }

  /**
   * The committed decision for an approval request, read from the Approvals module's own records.
   * The Control Plane Worker uses it to verify a Temporal approval signal before a gated step runs, so a
   * signal alone (forged, or delivered before the decision committed) can never release a step.
   */
  async getRecordedDecision(approvalId: string): Promise<{
    executionId: string;
    stepId: string;
    status: ApprovalStatus;
    requestedBy: string;
    decidedBy: string | null;
  } | null> {
    const [row] = await this.db
      .select({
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
  async countPending(): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(approvalRequests)
      .where(and(eq(approvalRequests.status, 'PENDING'), gt(approvalRequests.expiresAt, new Date())));
    return row?.n ?? 0;
  }

  // ---------------------------------------------------------------- API

  async list(query: ListApprovalsQuery, user: AuthUser): Promise<Page<ApprovalDto>> {
    const now = new Date();
    const conditions: SQL[] = [];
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
    const where = conditions.length > 0 ? and(...conditions) : undefined;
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

  async get(approvalId: string, user: AuthUser): Promise<ApprovalDto> {
    const [row] = await this.db.select().from(approvalRequests).where(eq(approvalRequests.id, approvalId)).limit(1);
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
   * Any failure before the commit rolls all of it back. After the commit the decision is final: the Temporal
   * signal is attempted once here and, if it fails, redelivered later (`redeliverPendingDecisions`), so a
   * signal failure never loses a committed decision or turns it into an error response.
   */
  async decide(approvalId: string, decision: ApprovalDecision, user: AuthUser, ctx: RequestContext): Promise<ApprovalDto> {
    if (!hasPermission(user.role, 'execution:approve')) throw AppError.forbidden();
    let committed: DecisionSignal;
    try {
      committed = await this.db.transaction(async (tx) => {
        const [row] = await tx.select().from(approvalRequests).where(eq(approvalRequests.id, approvalId)).for('update');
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
        const [updated] = await tx
          .update(approvalRequests)
          .set({ status: decision.decision, decidedBy: user.id, decidedAt: new Date(), reason, comment, signalDeliveredAt: null })
          .where(and(eq(approvalRequests.id, row.id), eq(approvalRequests.status, 'PENDING')))
          .returning({ id: approvalRequests.id });
        // Cannot happen while the row lock is held; kept so a decision can never overwrite a final status.
        if (!updated) throw AppError.conflict('APPROVAL_ALREADY_DECIDED', 'This approval is no longer pending.');

        const approved = decision.decision === 'APPROVED';
        await this.audit.record(
          {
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
          approvalId: row.id,
          executionId: row.executionId,
          stepId: row.stepId,
          decision: decision.decision,
          decidedBy: user.id,
          reason,
        };
      });
    } catch (err) {
      if (err instanceof AppError && err.code === 'SELF_APPROVAL_FORBIDDEN') {
        await this.audit.record({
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
    await this.deliverDecisionSignal(committed);
    return this.get(approvalId, user);
  }

  /**
   * Redelivers committed decisions whose signal has not been confirmed (the post-commit attempt failed, or the
   * process stopped before it). Run periodically by the Control Plane Worker. Safe to run concurrently and
   * repeatedly: a duplicate signal is harmless (the interpreter keeps one decision per step and verifies it
   * against the committed record).
   */
  async redeliverPendingDecisions(options: Partial<Record<keyof typeof REDELIVERY_DEFAULTS, number>> = {}): Promise<RedeliveryResult> {
    const { minAgeMs, retryAfterMs, batchSize } = { ...REDELIVERY_DEFAULTS, ...options };
    const now = Date.now();
    const rows = await this.db
      .select({
        approvalId: approvalRequests.id,
        executionId: approvalRequests.executionId,
        stepId: approvalRequests.stepId,
        status: approvalRequests.status,
        decidedBy: approvalRequests.decidedBy,
        reason: approvalRequests.reason,
      })
      .from(approvalRequests)
      .where(
        and(
          inArray(approvalRequests.status, ['APPROVED', 'REJECTED']),
          isNull(approvalRequests.signalDeliveredAt),
          lte(approvalRequests.decidedAt, new Date(now - minAgeMs)),
          or(isNull(approvalRequests.signalLastAttemptAt), lt(approvalRequests.signalLastAttemptAt, new Date(now - retryAfterMs))),
        ),
      )
      .orderBy(asc(approvalRequests.decidedAt))
      .limit(batchSize);

    const result: RedeliveryResult = { delivered: 0, notNeeded: 0, failed: 0 };
    for (const row of rows) {
      if (!row.decidedBy) continue; // excluded by approval_requests_decided_by_check
      const outcome = await this.deliverDecisionSignal({
        approvalId: row.approvalId,
        executionId: row.executionId,
        stepId: row.stepId,
        decision: row.status as 'APPROVED' | 'REJECTED',
        decidedBy: row.decidedBy,
        reason: row.reason,
      });
      if (outcome === 'delivered') result.delivered++;
      else if (outcome === 'not_needed') result.notNeeded++;
      else result.failed++;
    }
    return result;
  }

  // ---------------------------------------------------------------- helpers

  /**
   * One delivery attempt for a committed decision. Never throws: the decision is already final, so a failure
   * is counted on the row and left for redelivery.
   */
  private async deliverDecisionSignal(signal: DecisionSignal): Promise<SignalDeliveryOutcome> {
    let outcome: SignalDeliveryOutcome;
    try {
      const result = await this.executions.deliverApprovalDecision(signal);
      outcome = result === 'signalled' ? 'delivered' : 'not_needed';
    } catch (err) {
      outcome = 'failed';
      this.logger.warn(
        { approvalId: signal.approvalId, executionId: signal.executionId, code: err instanceof AppError ? err.code : 'UNKNOWN' },
        'Approval decision is committed but its signal failed; it will be redelivered',
      );
    }
    try {
      const now = new Date();
      await this.db
        .update(approvalRequests)
        .set({
          signalAttempts: sql`${approvalRequests.signalAttempts} + 1`,
          signalLastAttemptAt: now,
          ...(outcome === 'failed' ? {} : { signalDeliveredAt: now }),
        })
        .where(and(eq(approvalRequests.id, signal.approvalId), isNull(approvalRequests.signalDeliveredAt)));
    } catch (err) {
      // The marker stays NULL, so redelivery sends the (harmless) signal again.
      this.logger.warn({ approvalId: signal.approvalId, code: err instanceof AppError ? err.code : 'UNKNOWN' }, 'Could not record approval signal delivery');
    }
    return outcome;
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
