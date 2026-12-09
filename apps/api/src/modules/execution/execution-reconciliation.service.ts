import { Injectable, Logger } from '@nestjs/common';
import { and, asc, inArray, isNotNull, lte, notInArray } from 'drizzle-orm';
import {
  ACTIVE_EXECUTION_STATUSES,
  isTerminalExecutionStatus,
  type ExecutionReconciliationDto,
  type OrchestrationWorkflowState,
  type ReconciliationDeferReason,
} from '@forgeops/contracts';
import type { ActorRef } from '../../common/auth/auth-user';
import { AppError } from '../../common/errors/app-error';
import { AuditService } from '../audit/audit.service';
import { ExecutionControlService } from './execution-control.service';
import { executions, type ExecutionRow } from './execution.schema';
import { ExecutionStateStore, executionNotFound } from './execution-state.store';
import { TemporalGateway } from './temporal/temporal-gateway';

/** Scan tuning (Control Plane Worker loop). */
export const RECONCILIATION_DEFAULTS = {
  /** Executions changed more recently than this are left alone (a workflow may be starting or finishing). */
  minIdleMs: 2 * 60_000,
  /** One execution is inspected at most this often per process. */
  recheckMs: 5 * 60_000,
  /** A `not_found` answer acts only if a previous one, at least this old, confirms it. */
  notFoundConfirmMs: 60_000,
  /** Executions inspected per run, and rows read to choose them. */
  batchSize: 20,
  scanLimit: 200,
} as const;

export type ReconciliationOptions = Partial<Record<keyof typeof RECONCILIATION_DEFAULTS, number>>;

export interface ReconciliationRunResult {
  checked: number;
  reconciledFailed: number;
  reconciledCancelled: number;
  running: number;
  deferred: number;
  alreadyTerminal: number;
  /** Many workflows reported missing at once: none was failed (likely a wrong namespace or address). */
  suspectedMisconfiguration: boolean;
  /** Temporal could not be reached; the run stopped without changing anything. */
  temporalUnavailable: boolean;
}

interface RequestSource {
  source: 'scan' | 'operator';
  actor?: ActorRef | null;
  requestId?: string | null;
}

/**
 * Namespace-wide breaker (ADR-023): when at least 3 inspected workflows, and at least half of those
 * inspected, are `not_found`, the pattern points to a wrong Temporal namespace or address, so none is failed.
 * The scan and the operator endpoint apply the same rule.
 *
 * The counts must come from more than the executions due in one scan: executions become due at staggered times, so a
 * wrong address would show one or two `not_found` per scan and never reach three. Before a `not_found` is acted on,
 * the scan therefore widens the sample with `probeNamespace` (see reconcileOrphanedExecutions).
 */
export function isSuspectedMisconfiguration(notFound: number, inspected: number): boolean {
  return notFound >= 3 && notFound * 2 >= inspected;
}

/** Deferrals that retrying will not resolve: an operator has to look. */
const MANUAL_DEFER_REASONS: readonly ReconciliationDeferReason[] = ['WORKFLOW_COMPLETED', 'UNKNOWN_STATUS', 'SUSPECTED_MISCONFIGURATION'];

const DETAIL: Record<Exclude<ExecutionReconciliationDto['outcome'], 'deferred'> | ReconciliationDeferReason, string> = {
  reconciled_failed: 'The orchestration workflow is gone; the execution was marked FAILED (ORCHESTRATION_WORKFLOW_UNAVAILABLE).',
  reconciled_cancelled: 'The workflow was cancelled as requested; the execution was marked CANCELLED.',
  already_terminal: 'The execution has already finished; nothing was changed.',
  workflow_running: 'The orchestration workflow is still running; nothing was changed.',
  TEMPORAL_UNAVAILABLE: 'The orchestration engine could not be reached; nothing was changed. Try again later.',
  NOT_STARTED: 'The execution has not reached the orchestration engine yet; nothing was changed.',
  NOT_FOUND_UNCONFIRMED:
    'The orchestration workflow was not found. Nothing is changed until a second check at least 60 s later confirms it.',
  SUSPECTED_MISCONFIGURATION:
    'Many workflows were reported missing at once, which suggests a wrong Temporal namespace or address; nothing was changed.',
  WORKFLOW_COMPLETED:
    'The orchestration workflow completed, but the execution never recorded an outcome. Nothing was changed; manual investigation is required.',
  UNKNOWN_STATUS: 'The orchestration workflow is in an unexpected state; nothing was changed. Manual investigation is required.',
};

/**
 * Orchestration reconciliation (ADR-023), part of the Execution module (the only writer of execution state
 * and the only Temporal caller). Finds active executions whose interpreter workflow is definitely gone and
 * ends them through ExecutionControlService; it never starts a replacement workflow and never touches
 * approval records.
 *
 * Evidence rules: only Temporal's own answer counts. Running (or paused) → unchanged. Terminated, failed,
 * timed out, or cancelled without a ForgeOps cancel → FAILED (ORCHESTRATION_WORKFLOW_UNAVAILABLE).
 * Cancelled while the execution is CANCELLING → CANCELLED (existing cancellation semantics). Completed →
 * unchanged and reported (the interpreter records the outcome before completing, so this needs a human).
 * Not found → FAILED only after a second `not_found` at least 60 s later, and never when many workflows are
 * missing at once (the scan's own sample plus a read-only probe of other active workflows, taken only when a
 * `not_found` is about to be acted on) or when the scan is partial. Temporal unreachable, or any other error →
 * unchanged (deferred).
 *
 * The confirmation, recheck and audit-once state is kept in memory per process: a restart only delays a
 * reconciliation. Correctness rests on the execution row lock in ExecutionControlService.
 */
@Injectable()
export class ExecutionReconciliationService {
  private readonly logger = new Logger(ExecutionReconciliationService.name);
  private readonly lastChecked = new Map<string, number>();
  private readonly firstNotFound = new Map<string, number>();
  private readonly deferAudited = new Map<string, ReconciliationDeferReason>();

  constructor(
    private readonly store: ExecutionStateStore,
    private readonly control: ExecutionControlService,
    private readonly gateway: TemporalGateway,
    private readonly audit: AuditService,
  ) {}

  /**
   * One execution, on request (operator endpoint). Same rules as the scan, including the two-stage
   * `not_found` confirmation and the namespace-wide breaker (a `not_found` answer triggers a read-only probe
   * of other active workflows). There is no override that bypasses either rule.
   */
  async reconcileExecution(executionId: string, source: RequestSource, options: ReconciliationOptions = {}): Promise<ExecutionReconciliationDto> {
    const row = await this.store.find(executionId);
    if (!row) throw executionNotFound();
    if (isTerminalExecutionStatus(row.status)) {
      await this.audit.record({
        workspaceId: row.workspaceId,
        actor: source.actor ?? null,
        action: 'execution.reconciliation_skipped',
        targetType: 'execution',
        targetId: row.id,
        requestId: source.requestId ?? null,
        metadata: { reason: 'already_terminal', status: row.status, source: source.source },
      });
      return this.result(row.id, 'already_terminal', null, null, row.status);
    }
    if (row.temporalWorkflowId === null) return this.result(row.id, 'deferred', null, 'NOT_STARTED', row.status);
    let state: OrchestrationWorkflowState;
    try {
      state = await this.gateway.describeWorkflow(row.id);
    } catch (err) {
      this.logUnavailable(err, 1);
      return this.result(row.id, 'deferred', null, 'TEMPORAL_UNAVAILABLE', row.status);
    }
    this.lastChecked.set(row.id, Date.now());
    const opts = { ...RECONCILIATION_DEFAULTS, ...options };
    let misconfigured = false;
    if (state === 'not_found') {
      // The operator path applies the same namespace-wide breaker as the scan: one manual request must not
      // fail an execution while many other workflows are also reported missing (wrong namespace/address).
      const probe = await this.probeNamespace([row.id], opts.batchSize - 1);
      if (probe === 'unavailable') return this.result(row.id, 'deferred', state, 'TEMPORAL_UNAVAILABLE', row.status);
      misconfigured = isSuspectedMisconfiguration(probe.notFound + 1, probe.inspected + 1);
      if (misconfigured) {
        this.logger.error(
          { event: 'execution_reconciliation.suspected_misconfiguration', notFound: probe.notFound + 1, inspected: probe.inspected + 1, source: source.source },
          'Many orchestration workflows reported missing at once; no execution was failed (check TEMPORAL_NAMESPACE / TEMPORAL_ADDRESS)',
        );
      }
    }
    return this.apply(row, state, source, opts, misconfigured);
  }

  /**
   * Describes up to `limit` other active executions' workflows (read-only), excluding `excludeIds`, so the
   * namespace-wide breaker can use evidence beyond the executions at hand (a single-execution request, or a scan
   * whose due executions are too few). Any Temporal error makes the answer uncertain.
   */
  private async probeNamespace(excludeIds: string[], limit: number): Promise<{ notFound: number; inspected: number } | 'unavailable'> {
    if (limit <= 0) return { notFound: 0, inspected: 0 };
    const others = await this.store.db
      .select({ id: executions.id })
      .from(executions)
      .where(and(inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES]), isNotNull(executions.temporalWorkflowId), notInArray(executions.id, excludeIds)))
      .orderBy(asc(executions.updatedAt), asc(executions.id))
      .limit(limit);
    let notFound = 0;
    for (const other of others) {
      try {
        if ((await this.gateway.describeWorkflow(other.id)) === 'not_found') notFound++;
      } catch (err) {
        this.logUnavailable(err, others.length);
        return 'unavailable';
      }
    }
    return { notFound, inspected: others.length };
  }

  /** Periodic scan (Control Plane Worker). Inspects at most `batchSize` idle active executions per run. */
  async reconcileOrphanedExecutions(options: ReconciliationOptions = {}): Promise<ReconciliationRunResult> {
    const opts = { ...RECONCILIATION_DEFAULTS, ...options };
    const now = Date.now();
    this.prune(now, opts.recheckMs);
    const rows = await this.store.db
      .select()
      .from(executions)
      .where(
        and(
          inArray(executions.status, [...ACTIVE_EXECUTION_STATUSES]),
          isNotNull(executions.temporalWorkflowId),
          lte(executions.updatedAt, new Date(now - opts.minIdleMs)),
        ),
      )
      .orderBy(asc(executions.updatedAt), asc(executions.id))
      .limit(opts.scanLimit);
    const due = rows.filter((r) => now - (this.lastChecked.get(r.id) ?? Number.NEGATIVE_INFINITY) >= opts.recheckMs).slice(0, opts.batchSize);

    const result: ReconciliationRunResult = {
      checked: 0,
      reconciledFailed: 0,
      reconciledCancelled: 0,
      running: 0,
      deferred: 0,
      alreadyTerminal: 0,
      suspectedMisconfiguration: false,
      temporalUnavailable: false,
    };
    const described: Array<{ row: ExecutionRow; state: OrchestrationWorkflowState }> = [];
    for (const row of due) {
      try {
        described.push({ row, state: await this.gateway.describeWorkflow(row.id) });
      } catch (err) {
        // Uncertain: stop this run without changing anything; nothing is marked checked.
        this.logUnavailable(err, due.length - described.length);
        result.temporalUnavailable = true;
        result.deferred += due.length - described.length;
        break;
      }
    }
    const missing = described.filter((d) => d.state === 'not_found').length;
    let notFound = missing;
    let inspected = described.length;
    let misconfigured = isSuspectedMisconfiguration(notFound, inspected);
    // A partial scan (Temporal failed midway) cannot establish that a workflow is really gone: no `not_found` is
    // acted on. Other states (terminated, failed, ...) are definitive answers about that one workflow.
    let holdNotFound = result.temporalUnavailable;
    if (!misconfigured && !holdNotFound && described.some((d) => d.state === 'not_found' && this.notFoundConfirmed(d.row.id, opts))) {
      // About to fail an execution on `not_found`, with too little evidence in this scan alone (executions become due
      // at staggered times): read-only describe of other active workflows, once per scan, only now (M-1).
      const probe = await this.probeNamespace(due.map((r) => r.id), opts.batchSize);
      if (probe === 'unavailable') {
        result.temporalUnavailable = true;
        holdNotFound = true;
      } else {
        notFound += probe.notFound;
        inspected += probe.inspected;
        misconfigured = isSuspectedMisconfiguration(notFound, inspected);
      }
    }
    if (misconfigured) {
      result.suspectedMisconfiguration = true;
      this.logger.error(
        { event: 'execution_reconciliation.suspected_misconfiguration', notFound, inspected, source: 'scan' },
        'Many orchestration workflows reported missing at once; no execution was failed (check TEMPORAL_NAMESPACE / TEMPORAL_ADDRESS)',
      );
    }
    for (const { row, state } of described) {
      if (state === 'not_found' && holdNotFound && !misconfigured) {
        // Held, not inspected: retried on the next run, and any earlier `not_found` stays recorded.
        result.deferred++;
        continue;
      }
      this.lastChecked.set(row.id, now);
      result.checked++;
      let dto: ExecutionReconciliationDto;
      try {
        dto = await this.apply(row, state, { source: 'scan' }, opts, misconfigured);
      } catch (err) {
        this.logger.warn(
          { event: 'execution_reconciliation.error', executionId: row.id, code: err instanceof AppError ? err.code : 'UNKNOWN' },
          'Execution reconciliation failed; retrying on a later run',
        );
        result.deferred++;
        continue;
      }
      if (dto.outcome === 'reconciled_failed') result.reconciledFailed++;
      else if (dto.outcome === 'reconciled_cancelled') result.reconciledCancelled++;
      else if (dto.outcome === 'workflow_running') result.running++;
      else if (dto.outcome === 'already_terminal') result.alreadyTerminal++;
      else result.deferred++;
    }
    return result;
  }

  // ---------------------------------------------------------------- helpers

  /** A previous `not_found` for this execution is at least `notFoundConfirmMs` old, so the next one may act. */
  private notFoundConfirmed(executionId: string, opts: { notFoundConfirmMs: number }): boolean {
    const first = this.firstNotFound.get(executionId);
    return first !== undefined && Date.now() - first >= opts.notFoundConfirmMs;
  }

  private async apply(
    row: ExecutionRow,
    state: OrchestrationWorkflowState,
    source: RequestSource,
    opts: typeof RECONCILIATION_DEFAULTS | Record<keyof typeof RECONCILIATION_DEFAULTS, number>,
    misconfigured: boolean,
  ): Promise<ExecutionReconciliationDto> {
    const fields = { executionId: row.id, workflowId: row.workflowId, approvalId: row.pendingApprovalId, status: row.status, workflowState: state };
    if (state !== 'not_found') this.firstNotFound.delete(row.id);
    switch (state) {
      case 'running':
        this.deferAudited.delete(row.id);
        return this.result(row.id, 'workflow_running', state, null, row.status);
      case 'completed':
        return this.defer(row, state, 'WORKFLOW_COMPLETED', source);
      case 'continued_as_new':
      case 'unknown':
        return this.defer(row, state, 'UNKNOWN_STATUS', source);
      case 'not_found': {
        if (misconfigured) return this.defer(row, state, 'SUSPECTED_MISCONFIGURATION', source);
        const first = this.firstNotFound.get(row.id);
        if (first === undefined || Date.now() - first < opts.notFoundConfirmMs) {
          if (first === undefined) this.firstNotFound.set(row.id, Date.now());
          this.logger.warn({ event: 'execution_reconciliation.not_found_unconfirmed', ...fields }, 'Orchestration workflow not found; waiting for confirmation');
          return this.result(row.id, 'deferred', state, 'NOT_FOUND_UNCONFIRMED', row.status);
        }
        break;
      }
      case 'cancelled':
        if (row.status === 'CANCELLING') return this.finishCancelled(row, state, source);
        break;
      default:
        break; // terminated, failed, timed_out: definitely gone
    }
    const { outcome, status } = await this.control.failOrphanedExecution(row.id, { workflowState: state, ...source });
    this.firstNotFound.delete(row.id);
    this.deferAudited.delete(row.id);
    if (outcome === 'reconciled_failed') {
      this.logger.error(
        { event: 'execution_reconciliation.failed_orphan', ...fields, failureCode: 'ORCHESTRATION_WORKFLOW_UNAVAILABLE', source: source.source },
        'Execution failed: its orchestration workflow is gone',
      );
    }
    return this.result(row.id, outcome, state, null, status);
  }

  /** Workflow cancelled after a ForgeOps cancel request whose cleanup did not record CANCELLED. */
  private async finishCancelled(row: ExecutionRow, state: OrchestrationWorkflowState, source: RequestSource): Promise<ExecutionReconciliationDto> {
    try {
      await this.control.markCancelled(row.id);
    } catch (err) {
      if (err instanceof AppError && err.code === 'INVALID_STATE_TRANSITION') {
        const current = (await this.store.find(row.id))?.status ?? row.status;
        return this.result(row.id, 'already_terminal', state, null, current);
      }
      throw err;
    }
    const current = (await this.store.find(row.id))?.status ?? 'CANCELLED';
    await this.audit.record({
      workspaceId: row.workspaceId,
      actor: source.actor ?? null,
      action: 'execution.reconciled',
      targetType: 'execution',
      targetId: row.id,
      requestId: source.requestId ?? null,
      metadata: { workflowState: state, previousStatus: row.status, approvalId: row.pendingApprovalId, result: current, source: source.source },
    });
    this.logger.log({ event: 'execution_reconciliation.cancelled', executionId: row.id, workflowId: row.workflowId }, 'Cancelled execution finalised');
    return this.result(row.id, 'reconciled_cancelled', state, null, current);
  }

  /** Leaves the execution unchanged; audits the reason once per execution and reason (and on every operator request). */
  private async defer(
    row: ExecutionRow,
    state: OrchestrationWorkflowState,
    reason: ReconciliationDeferReason,
    source: RequestSource,
  ): Promise<ExecutionReconciliationDto> {
    const fields = { executionId: row.id, workflowId: row.workflowId, approvalId: row.pendingApprovalId, status: row.status, workflowState: state };
    this.logger.warn({ event: 'execution_reconciliation.deferred', ...fields, reason }, 'Execution left unchanged: orchestration state needs investigation');
    if (source.source === 'operator' || this.deferAudited.get(row.id) !== reason) {
      this.deferAudited.set(row.id, reason);
      await this.audit.record({
        workspaceId: row.workspaceId,
        actor: source.actor ?? null,
        action: 'execution.reconciliation_deferred',
        targetType: 'execution',
        targetId: row.id,
        outcome: 'failure',
        severity: 'warning',
        requestId: source.requestId ?? null,
        metadata: { workflowState: state, status: row.status, approvalId: row.pendingApprovalId, reason, source: source.source },
      });
    }
    return this.result(row.id, 'deferred', state, reason, row.status);
  }

  private result(
    executionId: string,
    outcome: ExecutionReconciliationDto['outcome'],
    workflowState: OrchestrationWorkflowState | null,
    deferReason: ReconciliationDeferReason | null,
    executionStatus: ExecutionReconciliationDto['executionStatus'],
  ): ExecutionReconciliationDto {
    return {
      executionId,
      outcome,
      workflowState,
      deferReason,
      executionStatus,
      manualInterventionRequired: deferReason !== null && MANUAL_DEFER_REASONS.includes(deferReason),
      detail: deferReason !== null ? DETAIL[deferReason] : DETAIL[outcome === 'deferred' ? 'UNKNOWN_STATUS' : outcome],
    };
  }

  private logUnavailable(err: unknown, skipped: number): void {
    this.logger.warn(
      { event: 'execution_reconciliation.temporal_unavailable', skipped, code: err instanceof AppError ? err.code : 'UNKNOWN' },
      'Orchestration state could not be read; executions left unchanged',
    );
  }

  private prune(now: number, recheckMs: number): void {
    for (const [id, at] of this.lastChecked) if (now - at > recheckMs * 4) this.lastChecked.delete(id);
    for (const [id, at] of this.firstNotFound) if (now - at > recheckMs * 4) this.firstNotFound.delete(id);
  }
}
