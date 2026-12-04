import { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { CSRF_HEADER, type ExecutionReconciliationDto } from '@forgeops/contracts';
import { ApprovalsService, type CreateApprovalRequestInput } from '../../src/modules/approvals/approvals.service';
import { ExecutionControlService } from '../../src/modules/execution/execution-control.service';
import { ExecutionReconciliationService } from '../../src/modules/execution/execution-reconciliation.service';
import { TemporalGateway } from '../../src/modules/execution/temporal/temporal-gateway';
import { createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';
import { auditActions, createPublishedWorkflow, executionRow, FakeTemporalGateway, startExecution, temporalDown, type WorkflowFixture } from './fixtures';

/**
 * Orchestration reconciliation (L4.4, ADR-023) on real PostgreSQL. Temporal lifecycle answers come from the
 * fake gateway here; the real mapping of Temporal statuses is covered in interpreter.int.test.ts.
 */
describe('Orchestration reconciliation (ADR-023)', () => {
  let ctx: TestContext;
  const gateway = new FakeTemporalGateway();
  let control: ExecutionControlService;
  let approvals: ApprovalsService;
  let reconciliation: ExecutionReconciliationService;
  let initiator: Session;
  let approver: Session;
  let operator: Session;
  let ids: Record<'initiator' | 'approver' | 'operator', string>;
  let wf: WorkflowFixture;
  let executionId: string;
  let approvalId: string;

  const post = (s: Session, path: string) => s.agent.post(`/api/v1${path}`).set(CSRF_HEADER, s.csrf);
  /** Scan options that consider every active execution at once. */
  const NOW = { minIdleMs: 0, recheckMs: 0, notFoundConfirmMs: 0 };

  function requestInput(exec: string): CreateApprovalRequestInput {
    return {
      executionId: exec,
      workflowId: wf.workflowId,
      workflowName: 'Release pipeline',
      versionNumber: 1,
      stepId: 'deploy',
      stepName: 'Deploy to staging',
      activityType: 'release.simulated-deploy',
      risk: 'high',
      simulated: true,
      stepInputs: { environment: 'staging', version: 'v1.0.0' },
      requestedBy: ids.initiator,
      expiresAt: new Date(Date.now() + 3_600_000),
    };
  }

  /** An execution started through the API, now waiting for approval of step "deploy". */
  async function waitingExecution(): Promise<{ executionId: string; approvalId: string }> {
    const exec = await startExecution(initiator, wf);
    await control.markRunning(exec);
    await control.markStepRunning(exec, 'log', 1);
    await control.recordStepResult({ executionId: exec, stepId: 'log', attempt: 1, outcome: 'succeeded', output: {} });
    const { approvalId: id } = await approvals.createApprovalRequest(requestInput(exec));
    await control.markWaitingForApproval(exec, 'deploy', id);
    return { executionId: exec, approvalId: id };
  }

  async function approvalRow(id: string): Promise<Record<string, unknown>> {
    const { rows } = await ctx.pool.query(
      `select status, decided_by, reason, signal_delivered_at, signal_attempts, signal_last_error from approval_requests where id = $1`,
      [id],
    );
    return rows[0] as Record<string, unknown>;
  }

  async function stepStatus(exec: string, stepId: string): Promise<Record<string, unknown>> {
    const { rows } = await ctx.pool.query(`select status, failure_category from execution_steps where execution_id = $1 and step_id = $2`, [exec, stepId]);
    return rows[0] as Record<string, unknown>;
  }

  /** Commits a decision while Temporal cannot be reached: committed, undelivered. */
  async function commitUndelivered(decision: 'approve' | 'reject', id = approvalId): Promise<void> {
    gateway.failSignal = temporalDown();
    await post(approver, `/approvals/${id}/${decision}`)
      .send(decision === 'reject' ? { reason: 'Not this release' } : {})
      .expect(200);
    await approvals.settleSignalDeliveries();
    gateway.failSignal = null;
  }

  const reconcile = (exec: string, options = {}) => reconciliation.reconcileExecution(exec, { source: 'scan' }, options);

  /** A separate connection holds the execution row lock while `start` runs, so the calls truly contend. */
  async function contendOnExecution(exec: string, waiters: number, start: () => Array<Promise<unknown>>): Promise<PromiseSettledResult<unknown>[]> {
    const blocker = new Client({ connectionString: inject('databaseUrl') });
    await blocker.connect();
    try {
      await blocker.query('begin');
      await blocker.query(`select id from executions where id = $1 for update`, [exec]);
      const running = start();
      const settled = Promise.allSettled(running);
      const deadline = Date.now() + 15_000;
      for (;;) {
        const { rows } = await blocker.query(
          `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
        );
        if (rows[0].n >= waiters) break;
        if (Date.now() > deadline) throw new Error(`expected ${waiters} lock waiters, saw ${rows[0].n}`);
        await new Promise((r) => setTimeout(r, 20));
      }
      await blocker.query('commit');
      return await settled;
    } finally {
      await blocker.end();
    }
  }

  beforeAll(async () => {
    ctx = await startTestApp({}, [{ provide: TemporalGateway, useValue: gateway }]);
    control = ctx.app.get(ExecutionControlService);
    approvals = ctx.app.get(ApprovalsService);
    reconciliation = ctx.app.get(ExecutionReconciliationService);
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await approvals.settleSignalDeliveries();
    gateway.reset();
    await resetDatabase(ctx.pool);
    ids = {
      initiator: (await createUser(ctx.pool, { email: 'ann@example.test', role: 'OWNER', displayName: 'Ann Owner' })).id,
      approver: (await createUser(ctx.pool, { email: 'bob@example.test', role: 'OWNER', displayName: 'Bob Owner' })).id,
      operator: (await createUser(ctx.pool, { email: 'op@example.test', role: 'OPERATOR', displayName: 'Oscar Operator' })).id,
    };
    initiator = await login(ctx.app, 'ann@example.test');
    approver = await login(ctx.app, 'bob@example.test');
    operator = await login(ctx.app, 'op@example.test');
    wf = await createPublishedWorkflow(ctx.pool, ids.initiator);
    ({ executionId, approvalId } = await waitingExecution());
  });

  describe('state transitions', () => {
    it('a workflow terminated before the approval signal was delivered: execution FAILED, decision kept', async () => {
      await commitUndelivered('approve');
      gateway.workflowStates.set(executionId, 'terminated');

      const result = await reconcile(executionId);
      expect(result).toMatchObject({
        executionId,
        outcome: 'reconciled_failed',
        workflowState: 'terminated',
        deferReason: null,
        executionStatus: 'FAILED',
        manualInterventionRequired: false,
      });
      const exec = await executionRow(ctx.pool, executionId);
      expect(exec).toMatchObject({ status: 'FAILED', failure_category: 'ORCHESTRATION_WORKFLOW_UNAVAILABLE', current_step_id: null, pending_approval_id: null });
      expect(exec.failure_reason).toBe('The orchestration workflow was terminated outside ForgeOps; the execution could not finish.');
      expect(exec.completed_at).not.toBeNull();
      expect(await stepStatus(executionId, 'deploy')).toEqual({ status: 'FAILED', failure_category: 'ORCHESTRATION_WORKFLOW_UNAVAILABLE' });

      // The committed decision is untouched, and reconciliation itself does not mark the signal delivered.
      expect(await approvalRow(approvalId)).toMatchObject({ status: 'APPROVED', decided_by: ids.approver, signal_delivered_at: null, signal_attempts: 1 });
      // No replacement workflow; nothing signalled.
      expect(gateway.starts).toHaveLength(1);
      expect(gateway.signals).toHaveLength(0);

      // Execution and approval audit trails stay distinct.
      // (The last three share one transaction, hence one timestamp: compared as a set.)
      const execAudit = (await auditActions(ctx.pool, executionId)).map((a) => a.action).sort();
      expect(execAudit).toEqual(['execution.failed', 'execution.orchestration_workflow_lost', 'execution.reconciled', 'execution.started']);
      expect((await auditActions(ctx.pool, approvalId)).map((a) => a.action)).toEqual(['approval.requested', 'approval.approved']);
      const lost = (await auditActions(ctx.pool, executionId)).find((a) => a.action === 'execution.orchestration_workflow_lost')!;
      expect(lost).toMatchObject({
        outcome: 'failure',
        severity: 'warning',
        metadata: { workflowState: 'terminated', previousStatus: 'WAITING_FOR_APPROVAL', approvalId, stepId: 'deploy', failureCode: 'ORCHESTRATION_WORKFLOW_UNAVAILABLE' },
      });

      // The next delivery attempt finds the execution finished: the decision is "not needed", still APPROVED.
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0, retryAfterMs: 0 })).toEqual({ delivered: 0, notNeeded: 1, failed: 0 });
      expect(await approvalRow(approvalId)).toMatchObject({ status: 'APPROVED', decided_by: ids.approver });
      expect(gateway.signals).toHaveLength(0);
    });

    it('a REJECTED decision stays REJECTED when its execution is reconciled', async () => {
      await commitUndelivered('reject');
      gateway.workflowStates.set(executionId, 'terminated');
      expect((await reconcile(executionId)).outcome).toBe('reconciled_failed');
      expect(await approvalRow(approvalId)).toMatchObject({ status: 'REJECTED', reason: 'Not this release', decided_by: ids.approver });
      expect((await executionRow(ctx.pool, executionId)).failure_category).toBe('ORCHESTRATION_WORKFLOW_UNAVAILABLE');
    });

    it('a workflow that cannot be found fails the execution only after a confirming second check', async () => {
      gateway.workflowStates.set(executionId, 'not_found');
      const first = await reconcile(executionId, { notFoundConfirmMs: 60_000 });
      expect(first).toMatchObject({ outcome: 'deferred', deferReason: 'NOT_FOUND_UNCONFIRMED', workflowState: 'not_found', executionStatus: 'WAITING_FOR_APPROVAL' });
      // Too soon to confirm.
      expect((await reconcile(executionId, { notFoundConfirmMs: 60_000 })).deferReason).toBe('NOT_FOUND_UNCONFIRMED');
      expect((await executionRow(ctx.pool, executionId)).status).toBe('WAITING_FOR_APPROVAL');
      // Confirmed (window elapsed): FAILED.
      const confirmed = await reconcile(executionId, { notFoundConfirmMs: 0 });
      expect(confirmed).toMatchObject({ outcome: 'reconciled_failed', workflowState: 'not_found', executionStatus: 'FAILED' });
      expect((await executionRow(ctx.pool, executionId)).failure_reason).toBe('The orchestration workflow no longer exists; the execution could not finish.');
      // No decision is invented: the request stays PENDING, never APPROVED or REJECTED.
      expect(await approvalRow(approvalId)).toMatchObject({ status: 'PENDING', decided_by: null, signal_delivered_at: null });
    });

    it.each(['failed', 'timed_out'] as const)('a workflow that %s outside the interpreter fails the execution', async (state) => {
      gateway.workflowStates.set(executionId, state);
      expect(await reconcile(executionId)).toMatchObject({ outcome: 'reconciled_failed', workflowState: state, executionStatus: 'FAILED' });
    });

    it('a workflow cancelled outside ForgeOps (no cancel requested) fails the execution', async () => {
      gateway.workflowStates.set(executionId, 'cancelled');
      expect(await reconcile(executionId)).toMatchObject({ outcome: 'reconciled_failed', workflowState: 'cancelled', executionStatus: 'FAILED' });
    });

    it('an intentionally cancelled workflow follows the cancellation semantics: CANCELLED, not FAILED', async () => {
      await post(initiator, `/executions/${executionId}/cancel`).send({}).expect(202);
      expect((await executionRow(ctx.pool, executionId)).status).toBe('CANCELLING');
      gateway.workflowStates.set(executionId, 'cancelled');
      expect(await reconcile(executionId)).toMatchObject({ outcome: 'reconciled_cancelled', executionStatus: 'CANCELLED' });
      expect((await executionRow(ctx.pool, executionId)).failure_category).toBeNull();
      expect((await auditActions(ctx.pool, executionId)).map((a) => a.action)).toEqual([
        'execution.started',
        'execution.cancel_requested',
        'execution.cancelled',
        'execution.reconciled',
      ]);
    });

    it('a cancel whose workflow was terminated no longer leaves the execution stuck in CANCELLING', async () => {
      await commitUndelivered('approve');
      await post(initiator, `/executions/${executionId}/cancel`).send({}).expect(202);
      gateway.workflowStates.set(executionId, 'terminated');
      expect(await reconcile(executionId)).toMatchObject({ outcome: 'reconciled_failed', executionStatus: 'FAILED' });
      const lost = (await auditActions(ctx.pool, executionId)).find((a) => a.action === 'execution.orchestration_workflow_lost')!;
      expect(lost.metadata).toMatchObject({ previousStatus: 'CANCELLING', cancelRequested: true });
      expect((await approvalRow(approvalId)).status).toBe('APPROVED');
    });

    it('an already terminal execution is not changed (skip is audited)', async () => {
      await control.failExecution(executionId, { category: 'PERMANENT', reason: 'step failed', stepId: 'deploy' });
      gateway.workflowStates.set(executionId, 'terminated');
      const result = await reconciliation.reconcileExecution(executionId, { source: 'operator' });
      expect(result).toMatchObject({ outcome: 'already_terminal', executionStatus: 'FAILED', workflowState: null });
      expect(await executionRow(ctx.pool, executionId)).toMatchObject({ status: 'FAILED', failure_category: 'PERMANENT' });
      expect(gateway.describes).toHaveLength(0);
      expect((await auditActions(ctx.pool, executionId)).filter((a) => a.action === 'execution.reconciliation_skipped')).toHaveLength(1);
    });

    it('a completed workflow is never marked FAILED: unchanged, flagged for manual investigation, audited once', async () => {
      gateway.workflowStates.set(executionId, 'completed');
      const result = await reconcile(executionId);
      expect(result).toMatchObject({ outcome: 'deferred', deferReason: 'WORKFLOW_COMPLETED', manualInterventionRequired: true, executionStatus: 'WAITING_FOR_APPROVAL' });
      await reconcile(executionId);
      expect((await executionRow(ctx.pool, executionId)).status).toBe('WAITING_FOR_APPROVAL');
      const deferred = (await auditActions(ctx.pool, executionId)).filter((a) => a.action === 'execution.reconciliation_deferred');
      expect(deferred).toHaveLength(1);
      expect(deferred[0]!.metadata).toMatchObject({ reason: 'WORKFLOW_COMPLETED', workflowState: 'completed' });
    });

    it.each(['unknown', 'continued_as_new'] as const)('an uncertain workflow status (%s) leaves the execution unchanged', async (state) => {
      gateway.workflowStates.set(executionId, state);
      expect(await reconcile(executionId)).toMatchObject({ outcome: 'deferred', deferReason: 'UNKNOWN_STATUS', manualInterventionRequired: true });
      expect((await executionRow(ctx.pool, executionId)).status).toBe('WAITING_FOR_APPROVAL');
    });

    it('a running workflow is left alone', async () => {
      expect(await reconcile(executionId)).toMatchObject({ outcome: 'workflow_running', workflowState: 'running', executionStatus: 'WAITING_FOR_APPROVAL' });
      expect((await auditActions(ctx.pool, executionId)).map((a) => a.action)).toEqual(['execution.started']);
    });

    it('a temporary Temporal outage never fails an execution, and reconciliation resumes after it', async () => {
      gateway.workflowStates.set(executionId, 'terminated');
      gateway.failDescribe = temporalDown();
      expect(await reconcile(executionId)).toMatchObject({ outcome: 'deferred', deferReason: 'TEMPORAL_UNAVAILABLE', workflowState: null, manualInterventionRequired: false });
      const run = await reconciliation.reconcileOrphanedExecutions(NOW);
      expect(run).toMatchObject({ temporalUnavailable: true, reconciledFailed: 0, checked: 0 });
      expect((await executionRow(ctx.pool, executionId)).status).toBe('WAITING_FOR_APPROVAL');
      expect((await auditActions(ctx.pool, executionId)).map((a) => a.action)).toEqual(['execution.started']);

      gateway.failDescribe = null; // Temporal is back
      expect(await reconciliation.reconcileOrphanedExecutions(NOW)).toMatchObject({ temporalUnavailable: false, reconciledFailed: 1, checked: 1 });
      expect((await executionRow(ctx.pool, executionId)).status).toBe('FAILED');
    });
  });

  describe('scan, idempotency and concurrency', () => {
    it('the scan skips recently changed executions and rechecks one execution at most once per interval', async () => {
      gateway.workflowStates.set(executionId, 'terminated');
      expect(await reconciliation.reconcileOrphanedExecutions({ minIdleMs: 60_000, recheckMs: 0 })).toMatchObject({ checked: 0 });
      expect(gateway.describes).toHaveLength(0);
      gateway.workflowStates.set(executionId, 'running');
      expect(await reconciliation.reconcileOrphanedExecutions({ minIdleMs: 0, recheckMs: 60_000 })).toMatchObject({ checked: 1, running: 1 });
      expect(await reconciliation.reconcileOrphanedExecutions({ minIdleMs: 0, recheckMs: 60_000 })).toMatchObject({ checked: 0 });
      expect(gateway.describes).toHaveLength(1);
    });

    it('many workflows missing at once (suspected misconfiguration): nothing is failed', async () => {
      const others = [await waitingExecution(), await waitingExecution()];
      for (const e of [executionId, ...others.map((o) => o.executionId)]) gateway.workflowStates.set(e, 'not_found');
      const run = await reconciliation.reconcileOrphanedExecutions(NOW);
      expect(run).toMatchObject({ suspectedMisconfiguration: true, reconciledFailed: 0, deferred: 3, checked: 3 });
      // Even "confirmed" by a second scan, the breaker still holds.
      expect(await reconciliation.reconcileOrphanedExecutions(NOW)).toMatchObject({ suspectedMisconfiguration: true, reconciledFailed: 0 });
      const { rows } = await ctx.pool.query(`select count(*)::int as n from executions where status = 'WAITING_FOR_APPROVAL'`);
      expect(rows[0].n).toBe(3);
      expect((await auditActions(ctx.pool, executionId)).filter((a) => a.action === 'execution.reconciliation_deferred')).toHaveLength(1);
    });

    it('repeated reconciliation applies the transition once', async () => {
      gateway.workflowStates.set(executionId, 'terminated');
      expect((await reconcile(executionId)).outcome).toBe('reconciled_failed');
      expect((await reconcile(executionId)).outcome).toBe('already_terminal');
      expect(await reconciliation.reconcileOrphanedExecutions(NOW)).toMatchObject({ checked: 0 }); // FAILED is not a candidate
      const actions = (await auditActions(ctx.pool, executionId)).map((a) => a.action);
      expect(actions.filter((a) => a === 'execution.failed')).toHaveLength(1);
      expect(actions.filter((a) => a === 'execution.reconciled')).toHaveLength(1);
      const { rows } = await ctx.pool.query(`select count(*)::int as n from notifications where kind = 'execution.failed'`);
      expect(rows[0].n).toBe(1);
    });

    it('concurrent reconcilers (two workers and an operator) on the locked row: exactly one transition', async () => {
      gateway.workflowStates.set(executionId, 'terminated');
      // At least two of them queue on the row lock; the third either queues too or arrives after the commit and
      // finds the execution terminal. Either way exactly one transition may happen.
      const settled = await contendOnExecution(executionId, 2, () => [
        reconcile(executionId),
        reconcile(executionId),
        reconciliation.reconcileExecution(executionId, { source: 'operator' }),
      ]);
      const outcomes = settled.map((s) => (s.status === 'fulfilled' ? (s.value as ExecutionReconciliationDto).outcome : 'rejected')).sort();
      expect(outcomes).toEqual(['already_terminal', 'already_terminal', 'reconciled_failed']);
      const actions = (await auditActions(ctx.pool, executionId)).map((a) => a.action);
      expect(actions.filter((a) => a === 'execution.failed')).toHaveLength(1);
      expect(actions.filter((a) => a === 'execution.orchestration_workflow_lost')).toHaveLength(1);
      expect(actions.filter((a) => a === 'execution.reconciliation_skipped')).toHaveLength(2);
    });

    it('cancel racing reconciliation: one valid outcome, never an invalid transition', async () => {
      gateway.workflowStates.set(executionId, 'terminated');
      const settled = await contendOnExecution(executionId, 2, () => [
        post(initiator, `/executions/${executionId}/cancel`).send({}).then((r) => r.status),
        reconcile(executionId),
      ]);
      const [cancel, rec] = settled as [PromiseSettledResult<number>, PromiseSettledResult<ExecutionReconciliationDto>];
      expect(cancel.status).toBe('fulfilled');
      expect(rec.status).toBe('fulfilled');
      const cancelStatus = (cancel as PromiseFulfilledResult<number>).value;
      const outcome = (rec as PromiseFulfilledResult<ExecutionReconciliationDto>).value.outcome;
      // Cancel first → CANCELLING, then reconciliation fails it. Reconciliation first → cancel is refused (409).
      expect([202, 409]).toContain(cancelStatus);
      expect(outcome).toBe('reconciled_failed');
      expect((await executionRow(ctx.pool, executionId)).status).toBe('FAILED');
      const actions = (await auditActions(ctx.pool, executionId)).map((a) => a.action);
      expect(actions.filter((a) => a === 'execution.failed')).toHaveLength(1);
      expect(actions).not.toContain('execution.cancelled');
    });

    it('an interpreter timeout racing reconciliation: exactly one terminal state wins', async () => {
      gateway.workflowStates.set(executionId, 'terminated');
      const settled = await contendOnExecution(executionId, 2, () => [
        control.markTimedOut(executionId, { reason: 'Approval timed out', stepId: 'deploy' }),
        reconcile(executionId),
      ]);
      const exec = await executionRow(ctx.pool, executionId);
      expect(['TIMED_OUT', 'FAILED']).toContain(exec.status);
      const [timeout, rec] = settled as [PromiseSettledResult<unknown>, PromiseSettledResult<unknown>];
      if (exec.status === 'TIMED_OUT') {
        expect(timeout.status).toBe('fulfilled');
        expect(rec).toMatchObject({ status: 'fulfilled', value: { outcome: 'already_terminal' } });
      } else {
        // The timeout lost: the state machine refuses FAILED → TIMED_OUT, nothing is written.
        expect(timeout).toMatchObject({ status: 'rejected', reason: { code: 'INVALID_STATE_TRANSITION' } });
        expect(rec).toMatchObject({ status: 'fulfilled', value: { outcome: 'reconciled_failed' } });
      }
      const actions = (await auditActions(ctx.pool, executionId)).map((a) => a.action);
      expect(actions.filter((a) => a === 'execution.failed' || a === 'execution.timed_out')).toHaveLength(1);
    });

    it('an approval timeout racing reconciliation leaves both records consistent', async () => {
      gateway.workflowStates.set(executionId, 'terminated');
      const [expired, rec] = await Promise.all([approvals.expireApproval(approvalId), reconcile(executionId)]);
      expect(expired).toEqual({ status: 'EXPIRED' });
      expect(rec.outcome).toBe('reconciled_failed');
      expect((await approvalRow(approvalId)).status).toBe('EXPIRED');
      expect((await executionRow(ctx.pool, executionId)).status).toBe('FAILED');
    });
  });

  describe('operator endpoint', () => {
    it('Owners reconcile; Operators, anonymous and CSRF-less requests are refused', async () => {
      gateway.workflowStates.set(executionId, 'terminated');
      expect((await post(operator, `/executions/${executionId}/reconcile`).send({})).status).toBe(403);
      expect((await request(ctx.app.getHttpServer()).post(`/api/v1/executions/${executionId}/reconcile`).send({})).status).toBe(403);
      expect((await approver.agent.post(`/api/v1/executions/${executionId}/reconcile`).send({})).status).toBe(403);
      expect((await post(approver, `/executions/00000000-0000-4000-8000-000000000000/reconcile`).send({})).status).toBe(404);
      expect((await executionRow(ctx.pool, executionId)).status).toBe('WAITING_FOR_APPROVAL');

      const res = await post(approver, `/executions/${executionId}/reconcile`).send({});
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        executionId,
        outcome: 'reconciled_failed',
        workflowState: 'terminated',
        deferReason: null,
        executionStatus: 'FAILED',
        manualInterventionRequired: false,
        detail: 'The orchestration workflow is gone; the execution was marked FAILED (ORCHESTRATION_WORKFLOW_UNAVAILABLE).',
      });
      expect(JSON.stringify(res.body)).not.toMatch(/execution-[0-9a-f]{8}-|7233|temporal/i);
      const lost = (await auditActions(ctx.pool, executionId)).find((a) => a.action === 'execution.reconciled')!;
      expect(lost.metadata).toMatchObject({ source: 'operator' });
      const { rows } = await ctx.pool.query(`select actor_id from audit_events where action = 'execution.reconciled'`);
      expect(rows[0].actor_id).toBe(ids.approver);

      // The execution detail explains the failure.
      const detail = await approver.agent.get(`/api/v1/executions/${executionId}`).expect(200);
      expect(detail.body).toMatchObject({ status: 'FAILED', failureCategory: 'ORCHESTRATION_WORKFLOW_UNAVAILABLE' });
    });
  });

  describe('reconciliation authorization (L4.5)', () => {
    it('requires execution:reconcile (Owners only); execution:cancel keeps its own meaning', async () => {
      const me = (await approver.agent.get('/api/v1/auth/me').expect(200)).body;
      expect(me.permissions).toEqual(expect.arrayContaining(['execution:reconcile', 'execution:cancel']));
      const opMe = (await operator.agent.get('/api/v1/auth/me').expect(200)).body;
      expect(opMe.permissions).not.toContain('execution:reconcile');
      expect(opMe.permissions).not.toContain('execution:cancel');

      gateway.workflowStates.set(executionId, 'running');
      expect((await post(operator, `/executions/${executionId}/reconcile`).send({})).status).toBe(403);
      expect((await post(operator, `/executions/${executionId}/cancel`).send({})).status).toBe(403);
      expect((await post(approver, `/executions/${executionId}/reconcile`).send({})).body).toMatchObject({ outcome: 'workflow_running' });
      expect((await post(approver, `/executions/${executionId}/cancel`).send({})).status).toBe(202);
    });
  });
});
