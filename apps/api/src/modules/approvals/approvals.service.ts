import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { and, count, desc, eq, gt, lte, or, sql, type SQL } from 'drizzle-orm';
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
 */
@Injectable()
export class ApprovalsService implements OnModuleInit {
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

  /** Marks a still-pending request EXPIRED (approval timeout, ADR-007 F3). Idempotent. */
  async expireApproval(approvalId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(approvalRequests)
        .set({ status: 'EXPIRED', decidedAt: new Date(), reason: 'The approval timed out.' })
        .where(and(eq(approvalRequests.id, approvalId), eq(approvalRequests.status, 'PENDING')))
        .returning();
      if (!row) {
        const [exists] = await tx.select({ id: approvalRequests.id }).from(approvalRequests).where(eq(approvalRequests.id, approvalId));
        if (!exists) throw approvalNotFound();
        return;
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
   * Records one decision. The approval row is locked (SELECT … FOR UPDATE), so concurrent decisions produce
   * exactly one winner. Execution validates its state and signals Temporal inside the same transaction:
   * if that fails, the decision is rolled back and can be retried.
   */
  async decide(approvalId: string, decision: ApprovalDecision, user: AuthUser, ctx: RequestContext): Promise<ApprovalDto> {
    if (!hasPermission(user.role, 'execution:approve')) throw AppError.forbidden();
    try {
      await this.db.transaction(async (tx) => {
        const [row] = await tx.select().from(approvalRequests).where(eq(approvalRequests.id, approvalId)).for('update');
        if (!row) throw approvalNotFound();
        if (row.requestedBy === user.id) {
          throw AppError.forbidden('You started this execution; another Owner must decide this approval.', 'SELF_APPROVAL_FORBIDDEN');
        }
        if (row.status !== 'PENDING') {
          throw AppError.conflict('APPROVAL_ALREADY_DECIDED', `This approval is no longer pending (${row.status}).`, { status: row.status });
        }
        if (isExpired(row)) throw AppError.conflict('APPROVAL_EXPIRED', 'This approval has expired.');

        const reason = decision.decision === 'REJECTED' ? decision.reason : null;
        const comment = decision.decision === 'APPROVED' ? (decision.comment ?? null) : null;
        const now = new Date();
        await tx
          .update(approvalRequests)
          .set({ status: decision.decision, decidedBy: user.id, decidedAt: now, reason, comment })
          .where(eq(approvalRequests.id, row.id));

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
        await this.executions.applyApprovalDecision({
          executionId: row.executionId,
          approvalId: row.id,
          stepId: row.stepId,
          decision: decision.decision,
          decidedBy: user.id,
          reason,
        });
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
    return this.get(approvalId, user);
  }

  // ---------------------------------------------------------------- helpers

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
