import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, count, desc, eq, gt, gte, inArray, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import {
  EXECUTION_STATUSES,
  REGISTRY_VERSION,
  effectiveApprovalRequired,
  findActivity,
  isTerminalExecutionStatus,
  type ExecutionDetailDto,
  type ExecutionLogDto,
  type ExecutionSnapshot,
  type ExecutionStatus,
  type ExecutionStepDto,
  type ExecutionSummaryDto,
  type listExecutionLogsQuerySchema,
  type listExecutionsQuerySchema,
  type Page,
  type StartExecutionRequest,
  type StartExecutionResponse,
} from '@forgeops/contracts';
import type { AuthUser, RequestContext } from '../../common/auth/auth-user';
import { APP_CONFIG, type AppConfig } from '../../common/config/config';
import type { Tx } from '../../common/database/database.module';
import { AppError } from '../../common/errors/app-error';
import { offsetOf, toPage } from '../../common/http/pagination';
import { AuditService } from '../audit/audit.service';
import { IdentityDirectoryService } from '../identity/identity-directory.service';
import { WorkflowPublicService } from '../workflow/workflow-public.service';
import {
  executionLogs,
  executions,
  executionSteps,
  type ExecutionRow,
  type ExecutionStepRow,
} from './execution.schema';
import { ExecutionStateStore, executionNotFound, isUniqueViolation, type CancellationListener, type TerminalListener } from './execution-state.store';
import { durationMs, IDEMPOTENCY_KEY_PATTERN } from './execution.util';
import { TemporalGateway, type ApprovalDecisionSignal } from './temporal/temporal-gateway';

export type ListExecutionsQuery = z.output<typeof listExecutionsQuerySchema>;
export type ListExecutionLogsQuery = z.output<typeof listExecutionLogsQuerySchema>;

export interface ExecutionLogPage {
  items: ExecutionLogDto[];
  /** Cursor for the next request (`afterId`); null when there are no more entries right now. */
  nextAfterId: string | null;
}

export interface ApplyApprovalDecisionInput extends ApprovalDecisionSignal {
  executionId: string;
}

/** What Approvals needs to create a request for a step (authoritative data owned by Execution). */
export interface ApprovalStepContext {
  /** The execution's workspace; the approval request is stored in the same one (ADR-027). */
  workspaceId: string;
  executionId: string;
  status: ExecutionStatus;
  triggeredBy: string;
  workflowId: string;
  workflowName: string;
  versionNumber: number;
  step: {
    stepId: string;
    name: string;
    activityType: string;
    activityVersion: number;
    approvalRequired: boolean;
    inputs: Record<string, unknown>;
  };
}

const TEMPORAL_UNAVAILABLE_MESSAGE = 'The orchestration engine is not available.';

function temporalUnavailable(): AppError {
  return AppError.unavailable('TEMPORAL_UNAVAILABLE', TEMPORAL_UNAVAILABLE_MESSAGE);
}

/**
 * Execution module public interface for the API controllers, Approvals and the Dashboard.
 * Execution is the only module that talks to Temporal, through TemporalGateway (ADR-007 F1).
 * Temporal identifiers are never returned (API_DESIGN.md §7).
 */
@Injectable()
export class ExecutionService {
  private readonly logger = new Logger(ExecutionService.name);

  constructor(
    private readonly store: ExecutionStateStore,
    private readonly gateway: TemporalGateway,
    private readonly workflows: WorkflowPublicService,
    private readonly directory: IdentityDirectoryService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private get db() {
    return this.store.db;
  }

  // ---------------------------------------------------------------- start

  /**
   * Starts an execution pinned to a published version (ADR-005). With an idempotency key, the same user
   * and key return the original execution instead of starting a second one.
   */
  async start(
    workflowId: string,
    body: StartExecutionRequest,
    idempotencyKey: string | undefined,
    user: AuthUser,
    ctx: RequestContext,
  ): Promise<StartExecutionResponse> {
    if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      throw AppError.badRequest('INVALID_IDEMPOTENCY_KEY', 'The Idempotency-Key header must be 1–100 visible ASCII characters.');
    }
    if (idempotencyKey) {
      const replay = await this.findReplay(workflowId, body.workflowVersionId, idempotencyKey, user.id);
      if (replay) return replay;
    }

    // Only a workflow of the caller's own workspace can be started (ADR-027).
    const version = await this.workflows.resolvePublishedVersion(user.workspaceId, workflowId, body.workflowVersionId);
    const executionId = randomUUID();
    const steps: ExecutionSnapshot['steps'] = version.definition.steps.map((step) => {
      const activity = findActivity(step.activityType, step.activityVersion);
      if (!activity || activity.availability.status !== 'available') {
        throw AppError.unprocessable(
          'ACTIVITY_UNAVAILABLE',
          `Step "${step.id}" uses activity ${step.activityType}@${step.activityVersion}, which is not available.`,
        );
      }
      return { ...step, approvalRequired: effectiveApprovalRequired(step, activity) };
    });
    if (steps.length === 0) throw AppError.unprocessable('EMPTY_WORKFLOW', 'The workflow version has no steps.');

    const snapshot: ExecutionSnapshot = {
      executionId,
      workflowId: version.workflowId,
      workflowName: version.workflowName,
      workflowVersionId: version.versionId,
      versionNumber: version.versionNumber,
      registryVersion: REGISTRY_VERSION,
      approvalTimeoutSeconds: this.config.APPROVAL_TIMEOUT_SECONDS,
      steps,
    };

    try {
      await this.db.transaction(async (tx) => {
        await tx.insert(executions).values({
          id: executionId,
          workspaceId: version.workspaceId,
          workflowId: version.workflowId,
          workflowVersionId: version.versionId,
          versionNumber: version.versionNumber,
          workflowName: version.workflowName,
          projectId: version.projectId,
          snapshot,
          status: 'QUEUED',
          triggeredBy: user.id,
          idempotencyKey: idempotencyKey ?? null,
        });
        await tx.insert(executionSteps).values(
          steps.map((step, index) => ({
            executionId,
            stepId: step.id,
            index,
            name: step.name,
            activityType: step.activityType,
            activityVersion: step.activityVersion,
            approvalRequired: step.approvalRequired,
            status: 'PENDING' as const,
          })),
        );
        await this.audit.record(
          {
            workspaceId: version.workspaceId,
            actor: ctx.actor,
            action: 'execution.started',
            targetType: 'execution',
            targetId: executionId,
            requestId: ctx.requestId,
            metadata: { workflowId: version.workflowId, workflowVersionId: version.versionId, versionNumber: version.versionNumber },
          },
          tx,
        );
      });
    } catch (err) {
      // Two concurrent requests with the same key: the loser returns the winner's execution.
      if (idempotencyKey && isUniqueViolation(err)) {
        const replay = await this.findReplay(workflowId, body.workflowVersionId, idempotencyKey, user.id);
        if (replay) return replay;
      }
      throw err;
    }

    await this.dispatchToTemporal(executionId, snapshot, ctx);
    return { executionId, workflowVersionId: version.versionId };
  }

  private async findReplay(
    workflowId: string,
    workflowVersionId: string,
    key: string,
    userId: string,
  ): Promise<StartExecutionResponse | null> {
    const [existing] = await this.db
      .select()
      .from(executions)
      .where(and(eq(executions.triggeredBy, userId), eq(executions.idempotencyKey, key)))
      .limit(1);
    if (!existing) return null;
    if (existing.workflowId !== workflowId || existing.workflowVersionId !== workflowVersionId) {
      throw AppError.conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different request.');
    }
    // The original request answered 503 because Temporal was unavailable; the replay answers the same.
    if (existing.temporalWorkflowId === null && existing.status === 'FAILED' && existing.failureCategory === 'INFRASTRUCTURE') {
      throw temporalUnavailable();
    }
    return { executionId: existing.id, workflowVersionId: existing.workflowVersionId };
  }

  private async dispatchToTemporal(executionId: string, snapshot: ExecutionSnapshot, ctx: RequestContext): Promise<void> {
    let temporalWorkflowId: string;
    try {
      if (!this.gateway.enabled) throw temporalUnavailable();
      ({ temporalWorkflowId } = await this.gateway.startExecution(snapshot));
    } catch (err) {
      this.logger.warn({ executionId, err: err instanceof AppError ? err.code : err }, 'Temporal start failed');
      await this.failNeverStarted(executionId, ctx);
      throw temporalUnavailable();
    }

    const [row] = await this.db
      .update(executions)
      .set({ temporalWorkflowId, updatedAt: new Date() })
      .where(eq(executions.id, executionId))
      .returning({ status: executions.status });
    // Cancelled while the start call was in flight: make sure the interpreter is told to stop.
    if (row && (row.status === 'CANCELLED' || row.status === 'CANCELLING')) {
      await this.gateway.cancelExecution(executionId).catch((err: unknown) => {
        this.logger.warn({ executionId, err }, 'Cancel after late start failed');
      });
    }
  }

  /** QUEUED → FAILED (INFRASTRUCTURE) when the execution never reached Temporal. */
  private async failNeverStarted(executionId: string, ctx: RequestContext): Promise<void> {
    const reason = 'The orchestration engine (Temporal) was unavailable; the execution was not started.';
    await this.db.transaction(async (tx) => {
      const row = await this.store.lock(tx, executionId);
      if (row.status !== 'QUEUED') return;
      await this.store.transition(tx, row, 'FAILED', {
        failureCategory: 'INFRASTRUCTURE',
        failureReason: reason,
        completedAt: new Date(),
        currentStepId: null,
      });
      await this.store.settleSteps(tx, executionId, { activeTo: 'SKIPPED' });
      await this.audit.record(
        {
          workspaceId: row.workspaceId,
          actor: null,
          action: 'execution.failed',
          targetType: 'execution',
          targetId: executionId,
          outcome: 'failure',
          severity: 'warning',
          requestId: ctx.requestId,
          metadata: { category: 'INFRASTRUCTURE', reason },
        },
        tx,
      );
      await this.store.notifyTerminal(tx, row);
    });
  }

  // ---------------------------------------------------------------- queries

  async list(workspaceId: string, query: ListExecutionsQuery): Promise<Page<ExecutionSummaryDto>> {
    const conditions: SQL[] = [eq(executions.workspaceId, workspaceId)];
    if (query.status) conditions.push(eq(executions.status, query.status));
    if (query.workflowId) conditions.push(eq(executions.workflowId, query.workflowId));
    if (query.projectId) conditions.push(eq(executions.projectId, query.projectId));
    if (query.triggeredBy) conditions.push(eq(executions.triggeredBy, query.triggeredBy));
    const where = and(...conditions);
    const direction = query.order === 'asc' ? sql`asc` : sql`desc`;
    const sortColumn = query.sort === 'completedAt' ? executions.completedAt : executions.createdAt;

    const [rows, totals] = await Promise.all([
      this.db
        .select()
        .from(executions)
        .where(where)
        .orderBy(sql`${sortColumn} ${direction} nulls last`, query.order === 'asc' ? asc(executions.id) : desc(executions.id))
        .limit(query.pageSize)
        .offset(offsetOf(query.page, query.pageSize)),
      this.db.select({ total: count() }).from(executions).where(where),
    ]);
    return toPage(await this.toSummaries(rows), totals[0]?.total ?? 0, query.page, query.pageSize);
  }

  /** Most recent executions, optionally only failed ones (Dashboard). */
  async listRecent(workspaceId: string, limit: number, onlyFailed = false): Promise<ExecutionSummaryDto[]> {
    const rows = await this.db
      .select()
      .from(executions)
      .where(
        and(eq(executions.workspaceId, workspaceId), onlyFailed ? sql`${executions.status} in ('FAILED', 'TIMED_OUT')` : undefined),
      )
      .orderBy(desc(executions.createdAt), desc(executions.id))
      .limit(Math.min(Math.max(limit, 1), 100));
    return this.toSummaries(rows);
  }

  async getDetail(workspaceId: string, executionId: string): Promise<ExecutionDetailDto> {
    const row = await this.findInWorkspace(workspaceId, executionId);
    const steps = await this.db
      .select()
      .from(executionSteps)
      .where(eq(executionSteps.executionId, executionId))
      .orderBy(asc(executionSteps.index));
    const [summary] = await this.toSummaries([row], steps);
    return {
      ...summary!,
      steps: steps.map(toStepDto),
      cancelRequestedBy: row.cancelRequestedBy,
      cancelRequestedAt: row.cancelRequestedAt?.toISOString() ?? null,
      pendingApprovalId: row.status === 'WAITING_FOR_APPROVAL' ? row.pendingApprovalId : null,
    };
  }

  async listLogs(workspaceId: string, executionId: string, query: ListExecutionLogsQuery): Promise<ExecutionLogPage> {
    let afterId = 0;
    if (query.afterId !== undefined && query.afterId !== '') {
      if (!/^\d{1,15}$/.test(query.afterId)) throw AppError.badRequest('INVALID_CURSOR', 'afterId must be a log entry id.');
      afterId = Number(query.afterId);
    }
    await this.findInWorkspace(workspaceId, executionId);
    const rows = await this.db
      .select()
      .from(executionLogs)
      .where(and(eq(executionLogs.executionId, executionId), gt(executionLogs.id, afterId)))
      .orderBy(asc(executionLogs.id))
      .limit(query.limit);
    const items = rows.map((r) => ({
      id: String(r.id),
      executionId: r.executionId,
      stepId: r.stepId,
      level: r.level,
      message: r.message,
      createdAt: r.createdAt.toISOString(),
    }));
    return { items, nextAfterId: items.length > 0 ? items[items.length - 1]!.id : query.afterId || null };
  }

  /** Count of executions per status (Dashboard). Every status is present, zero when absent. */
  async getStatusCounts(workspaceId: string): Promise<Record<ExecutionStatus, number>> {
    const rows = await this.db
      .select({ status: executions.status, n: count() })
      .from(executions)
      .where(eq(executions.workspaceId, workspaceId))
      .groupBy(executions.status);
    const out = Object.fromEntries(EXECUTION_STATUSES.map((s) => [s, 0])) as Record<ExecutionStatus, number>;
    for (const r of rows) out[r.status] = r.n;
    return out;
  }

  /** Executions created per UTC day for the last `days` days, split into completed / failed / other (Dashboard). */
  async getDailyTrend(workspaceId: string, days: number): Promise<Array<{ date: string; completed: number; failed: number; other: number }>> {
    const span = Math.min(Math.max(Math.trunc(days), 1), 90);
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    since.setUTCDate(since.getUTCDate() - (span - 1));
    const day = sql<string>`to_char(${executions.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;
    const rows = await this.db
      .select({
        date: day,
        completed: sql<number>`count(*) filter (where ${executions.status} = 'COMPLETED')`.mapWith(Number),
        failed: sql<number>`count(*) filter (where ${executions.status} in ('FAILED', 'TIMED_OUT'))`.mapWith(Number),
        total: count(),
      })
      .from(executions)
      .where(and(eq(executions.workspaceId, workspaceId), gte(executions.createdAt, since)))
      .groupBy(day);
    const byDate = new Map(rows.map((r) => [r.date, r]));
    const out: Array<{ date: string; completed: number; failed: number; other: number }> = [];
    for (let i = 0; i < span; i++) {
      const d = new Date(since);
      d.setUTCDate(since.getUTCDate() + i);
      const key = d.toISOString().slice(0, 10);
      const r = byDate.get(key);
      out.push({ date: key, completed: r?.completed ?? 0, failed: r?.failed ?? 0, other: r ? r.total - r.completed - r.failed : 0 });
    }
    return out;
  }

  // ---------------------------------------------------------------- cancel

  /**
   * Requests cancellation (Owner, `execution:cancel`). QUEUED executions that never reached Temporal are
   * cancelled directly; others move to CANCELLING and the interpreter reports CANCELLED after cleanup.
   */
  async cancel(executionId: string, user: AuthUser, ctx: RequestContext): Promise<ExecutionDetailDto> {
    const changed = await this.db.transaction(async (tx) => {
      const row = await this.store.lock(tx, executionId);
      // Another workspace's execution is reported exactly like a missing one (ADR-027); nothing is written.
      if (row.workspaceId !== user.workspaceId) throw executionNotFound();
      if (row.status === 'CANCELLING') return false;
      if (isTerminalExecutionStatus(row.status)) {
        throw AppError.conflict('EXECUTION_NOT_CANCELLABLE', `A ${row.status} execution cannot be cancelled.`, { status: row.status });
      }
      const now = new Date();
      const requested = { cancelRequestedBy: user.id, cancelRequestedAt: now };
      const auditBase = { workspaceId: row.workspaceId, actor: ctx.actor, targetType: 'execution', targetId: executionId, requestId: ctx.requestId };

      if (row.status === 'QUEUED' && row.temporalWorkflowId === null) {
        await this.store.transition(tx, row, 'CANCELLED', { ...requested, completedAt: now, currentStepId: null, pendingApprovalId: null });
        await this.store.settleSteps(tx, executionId, { activeTo: 'CANCELLED' });
        await this.audit.record({ ...auditBase, action: 'execution.cancel_requested', metadata: { from: 'QUEUED' } }, tx);
        await this.audit.record({ ...auditBase, action: 'execution.cancelled', metadata: { reachedOrchestrator: false } }, tx);
        return true;
      }

      const from = row.status;
      await this.store.transition(tx, row, 'CANCELLING', requested);
      await this.audit.record({ ...auditBase, action: 'execution.cancel_requested', metadata: { from } }, tx);
      // Inside the transaction: if Temporal cannot be told, nothing changes and the caller gets 503.
      await this.callGateway(() => this.gateway.cancelExecution(executionId));
      return true;
    });
    if (changed) await this.store.runCancellationListeners(executionId);
    return this.getDetail(user.workspaceId, executionId);
  }

  // ---------------------------------------------------------------- approvals (public interface for Approvals)

  /**
   * Part of the Approvals decision transaction (security review L4): locks the execution row in the caller's
   * transaction and checks that it is waiting for exactly this approval. Lock order is always approval row →
   * execution row. Holding the lock until the decision commits serialises the decision with cancel, timeout
   * and resume, which all lock the execution row first. Writes nothing; Temporal is not called here.
   */
  async assertAwaitingApproval(tx: Tx, input: { executionId: string; approvalId: string; stepId: string }): Promise<void> {
    const row = await this.store.lock(tx, input.executionId);
    if (row.status !== 'WAITING_FOR_APPROVAL' || row.pendingApprovalId !== input.approvalId || row.currentStepId !== input.stepId) {
      throw AppError.conflict(
        'EXECUTION_NOT_WAITING_FOR_APPROVAL',
        `The execution is ${row.status} and is not waiting for this approval.`,
        { status: row.status },
      );
    }
  }

  /**
   * Delivers a committed approval decision to the interpreter (ADR-007 F1: only Execution signals Temporal).
   * Called after the decision has committed, and again by redelivery, so it must be safe to repeat: the
   * interpreter keeps one decision per step and verifies it against the committed record.
   * Returns `not_waiting` without signalling when the execution has already moved on (resumed, timed out,
   * cancelled or failed): the signal is no longer needed. Throws 503 TEMPORAL_UNAVAILABLE when the signal fails.
   */
  async deliverApprovalDecision(input: ApplyApprovalDecisionInput): Promise<'signalled' | 'not_waiting'> {
    const row = await this.store.find(input.executionId);
    if (!row) throw executionNotFound();
    if (row.status !== 'WAITING_FOR_APPROVAL' || row.pendingApprovalId !== input.approvalId || row.currentStepId !== input.stepId) {
      return 'not_waiting';
    }
    const { executionId: _id, ...signal } = input;
    await this.callGateway(() => this.gateway.signalApprovalDecision(input.executionId, signal));
    return 'signalled';
  }

  /** Authoritative execution + step data for creating an approval request. */
  async getApprovalStepContext(executionId: string, stepId: string): Promise<ApprovalStepContext> {
    const row = await this.store.find(executionId);
    if (!row) throw executionNotFound();
    const step = row.snapshot.steps.find((s) => s.id === stepId);
    if (!step) throw AppError.notFound('Execution step', 'STEP_NOT_FOUND');
    return {
      executionId: row.id,
      workspaceId: row.workspaceId,
      status: row.status,
      triggeredBy: row.triggeredBy,
      workflowId: row.workflowId,
      workflowName: row.workflowName,
      versionNumber: row.versionNumber,
      step: {
        stepId: step.id,
        name: step.name,
        activityType: step.activityType,
        activityVersion: step.activityVersion,
        approvalRequired: step.approvalRequired,
        inputs: step.inputs,
      },
    };
  }

  /** Current status of an execution, or null if it does not exist. */
  async getStatus(executionId: string): Promise<ExecutionStatus | null> {
    return (await this.store.find(executionId))?.status ?? null;
  }

  /** Called after an execution is cancelled (request or final). Used by Approvals to cancel pending requests. */
  onCancellation(listener: CancellationListener): void {
    this.store.onCancellation(listener);
  }

  /**
   * Called after an execution reached a terminal state (L4.5). Used by Approvals to invalidate a request that
   * can no longer be decided. Best effort: Approvals' periodic sweep (`getStatuses`) retries any miss.
   */
  onTerminal(listener: TerminalListener): void {
    this.store.onTerminal(listener);
  }

  /** Current status of each given execution; unknown ids are absent from the map. */
  async getStatuses(executionIds: readonly string[]): Promise<Map<string, ExecutionStatus>> {
    if (executionIds.length === 0) return new Map();
    const rows = await this.db
      .select({ id: executions.id, status: executions.status })
      .from(executions)
      .where(inArray(executions.id, [...executionIds]));
    return new Map(rows.map((r) => [r.id, r.status]));
  }

  // ---------------------------------------------------------------- helpers

  /** The execution if it belongs to the workspace; another workspace's execution is 404 like a missing one (ADR-027). */
  /** Workspace an execution belongs to, or null when it does not exist (Control Plane audit of security events). */
  async getWorkspaceId(executionId: string): Promise<string | null> {
    const row = await this.store.find(executionId);
    return row?.workspaceId ?? null;
  }

  async findInWorkspace(workspaceId: string, executionId: string): Promise<ExecutionRow> {
    const row = await this.store.find(executionId);
    if (!row || row.workspaceId !== workspaceId) throw executionNotFound();
    return row;
  }

  private async callGateway(call: () => Promise<void>): Promise<void> {
    if (!this.gateway.enabled) throw temporalUnavailable();
    try {
      await call();
    } catch (err) {
      if (err instanceof AppError) throw err;
      this.logger.warn({ err }, 'Temporal call failed');
      throw temporalUnavailable();
    }
  }

  private async toSummaries(rows: ExecutionRow[], knownSteps?: ExecutionStepRow[]): Promise<ExecutionSummaryDto[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const stepCounts = new Map<string, { total: number; done: number }>();
    if (knownSteps && rows.length === 1) {
      stepCounts.set(rows[0]!.id, { total: knownSteps.length, done: knownSteps.filter((s) => s.status === 'SUCCEEDED').length });
    } else {
      const counts = await this.db
        .select({
          executionId: executionSteps.executionId,
          total: count(),
          done: sql<number>`count(*) filter (where ${executionSteps.status} = 'SUCCEEDED')`.mapWith(Number),
        })
        .from(executionSteps)
        .where(inArray(executionSteps.executionId, ids))
        .groupBy(executionSteps.executionId);
      for (const c of counts) stepCounts.set(c.executionId, { total: c.total, done: c.done });
    }
    const users = await this.directory.getUserSummaries(rows.map((r) => r.triggeredBy));
    return rows.map((r) => ({
      id: r.id,
      workflowId: r.workflowId,
      workflowName: r.workflowName,
      workflowVersionId: r.workflowVersionId,
      versionNumber: r.versionNumber,
      projectId: r.projectId,
      status: r.status,
      triggeredBy: r.triggeredBy,
      triggeredByName: users.get(r.triggeredBy)?.displayName ?? 'Unknown user',
      createdAt: r.createdAt.toISOString(),
      startedAt: r.startedAt?.toISOString() ?? null,
      completedAt: r.completedAt?.toISOString() ?? null,
      durationMs: durationMs(r.startedAt, r.completedAt),
      failureCategory: r.failureCategory,
      failureReason: r.failureReason,
      currentStepId: r.currentStepId,
      stepCount: stepCounts.get(r.id)?.total ?? 0,
      completedStepCount: stepCounts.get(r.id)?.done ?? 0,
    }));
  }
}

function toStepDto(s: ExecutionStepRow): ExecutionStepDto {
  return {
    stepId: s.stepId,
    index: s.index,
    name: s.name,
    activityType: s.activityType,
    activityVersion: s.activityVersion,
    approvalRequired: s.approvalRequired,
    status: s.status,
    attempt: s.attempt,
    startedAt: s.startedAt?.toISOString() ?? null,
    completedAt: s.completedAt?.toISOString() ?? null,
    output: s.output ?? null,
    failureCategory: s.failureCategory,
    failureReason: s.failureReason,
  };
}
