import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CSRF_HEADER } from '@forgeops/contracts';
import { ExecutionControlService } from '../../src/modules/execution/execution-control.service';
import { LOG_LIMIT_WARNING, LOG_LIMITS } from '../../src/modules/execution/execution.util';
import { TemporalGateway } from '../../src/modules/execution/temporal/temporal-gateway';
import { ApprovalsService } from '../../src/modules/approvals/approvals.service';
import { sql } from 'drizzle-orm';
import { CONTROL_PLANE_WRITE_BOUNDS } from '../../src/common/database/bounded-transaction';
import type { Tx } from '../../src/common/database/database.module';
import { AuditService, type AuditRecordInput } from '../../src/modules/audit/audit.service';
import { createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';
import { auditActions, createPublishedWorkflow, executionRow, FakeTemporalGateway, startExecution, stepStatuses, type WorkflowFixture } from './fixtures';

const NOT_FOUND_ID = '00000000-0000-4000-8000-000000000000';

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toMatchObject({ code });
}

describe('ExecutionControlService (Control Plane Worker interface)', () => {
  let ctx: TestContext;
  const gateway = new FakeTemporalGateway();
  let control: ExecutionControlService;
  let approvals: ApprovalsService;
  let owner: Session;
  let ownerId: string;
  let wf: WorkflowFixture;
  let id: string;

  beforeAll(async () => {
    ctx = await startTestApp({}, [{ provide: TemporalGateway, useValue: gateway }]);
    control = ctx.app.get(ExecutionControlService);
    approvals = ctx.app.get(ApprovalsService);
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    gateway.reset();
    await resetDatabase(ctx.pool);
    ownerId = (await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER' })).id;
    owner = await login(ctx.app, 'owner@example.test');
    wf = await createPublishedWorkflow(ctx.pool, ownerId);
    id = await startExecution(owner, wf);
  });

  async function toWaiting(): Promise<string> {
    await control.markRunning(id);
    await control.markStepRunning(id, 'log', 1);
    await control.recordStepResult({ executionId: id, stepId: 'log', attempt: 1, outcome: 'succeeded', output: { logged: true, length: 5 } });
    const { approvalId } = await approvals.createApprovalRequest({
      executionId: id,
      workflowId: wf.workflowId,
      workflowName: 'x',
      versionNumber: 1,
      stepId: 'deploy',
      stepName: 'x',
      activityType: 'release.simulated-deploy',
      risk: 'high',
      simulated: true,
      stepInputs: {},
      requestedBy: ownerId,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await control.markWaitingForApproval(id, 'deploy', approvalId);
    return approvalId;
  }

  it('runs the happy path QUEUED → RUNNING → WAITING → RUNNING → COMPLETED and audits + notifies', async () => {
    const approvalId = await toWaiting();
    let row = await executionRow(ctx.pool, id);
    expect(row).toMatchObject({ status: 'WAITING_FOR_APPROVAL', pending_approval_id: approvalId, current_step_id: 'deploy' });
    expect(row.started_at).not.toBeNull();
    const detail = await owner.agent.get(`/api/v1/executions/${id}`).expect(200);
    expect(detail.body.pendingApprovalId).toBe(approvalId);
    expect(detail.body.completedStepCount).toBe(1);

    await control.resumeAfterApproval(id, 'deploy');
    await control.markStepRunning(id, 'deploy', 1);
    await control.recordStepResult({
      executionId: id,
      stepId: 'deploy',
      attempt: 1,
      outcome: 'succeeded',
      output: { simulated: true, environment: 'staging', version: 'v1.0.0', deploymentRef: 'sim-1' },
      logs: [{ level: 'info', message: 'deployed (simulated)' }],
    });
    await control.completeExecution(id);
    row = await executionRow(ctx.pool, id);
    expect(row).toMatchObject({ status: 'COMPLETED', current_step_id: null, pending_approval_id: null });
    expect(row.completed_at).not.toBeNull();
    expect(await stepStatuses(ctx.pool, id)).toEqual({ log: 'SUCCEEDED', deploy: 'SUCCEEDED' });
    expect((await auditActions(ctx.pool, id)).map((a) => a.action)).toContain('execution.completed');
    const { rows: notes } = await ctx.pool.query(`select kind, link, recipient_id from notifications where kind = 'execution.completed'`);
    expect(notes).toEqual([{ kind: 'execution.completed', link: `/executions/${id}`, recipient_id: ownerId }]);

    // Repeats of applied transitions are no-ops; the notification is not duplicated.
    await control.completeExecution(id);
    const { rows: again } = await ctx.pool.query(`select count(*)::int as n from notifications where kind = 'execution.completed'`);
    expect(again[0].n).toBe(1);
    const logs = await owner.agent.get(`/api/v1/executions/${id}/logs`).expect(200);
    expect(logs.body.items.map((l: { message: string }) => l.message)).toEqual(['deployed (simulated)']);
  });

  it('treats repeated transitions as no-ops', async () => {
    await control.markRunning(id);
    await control.markRunning(id);
    await control.markStepRunning(id, 'log', 1);
    await control.markStepRunning(id, 'log', 1);
    const approvalId = await toWaitingFromRunning();
    await control.markWaitingForApproval(id, 'deploy', approvalId);
    await control.resumeAfterApproval(id, 'deploy');
    await control.resumeAfterApproval(id, 'deploy');
    expect((await executionRow(ctx.pool, id)).status).toBe('RUNNING');
    await control.failExecution(id, { category: 'PERMANENT', reason: 'x' });
    await control.failExecution(id, { category: 'PERMANENT', reason: 'x' });
    expect((await auditActions(ctx.pool, id)).filter((a) => a.action === 'execution.failed')).toHaveLength(1);
  });

  async function toWaitingFromRunning(): Promise<string> {
    await control.recordStepResult({ executionId: id, stepId: 'log', attempt: 1, outcome: 'succeeded', output: {} });
    const { approvalId } = await approvals.createApprovalRequest({
      executionId: id,
      workflowId: wf.workflowId,
      workflowName: 'x',
      versionNumber: 1,
      stepId: 'deploy',
      stepName: 'x',
      activityType: 'release.simulated-deploy',
      risk: 'high',
      simulated: true,
      stepInputs: {},
      requestedBy: ownerId,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await control.markWaitingForApproval(id, 'deploy', approvalId);
    return approvalId;
  }

  it('rejects invalid transitions with 409 INVALID_STATE_TRANSITION', async () => {
    await expectCode(control.completeExecution(id), 'INVALID_STATE_TRANSITION'); // QUEUED → COMPLETED
    await expectCode(control.markStepRunning(id, 'log', 1), 'INVALID_STATE_TRANSITION'); // not RUNNING
    await expectCode(control.resumeAfterApproval(id, 'deploy'), 'INVALID_STATE_TRANSITION');
    await expectCode(control.markCancelled(NOT_FOUND_ID), 'EXECUTION_NOT_FOUND');
    await control.markRunning(id);
    await expectCode(control.markCancelled(id), 'INVALID_STATE_TRANSITION'); // RUNNING → CANCELLED needs CANCELLING
    await control.completeExecution(id);
    await expectCode(control.markRunning(id), 'INVALID_STATE_TRANSITION');
    await expectCode(control.failExecution(id, { category: 'PERMANENT', reason: 'late' }), 'INVALID_STATE_TRANSITION');
    await expectCode(control.markTimedOut(id, { reason: 'late' }), 'INVALID_STATE_TRANSITION');
    expect((await executionRow(ctx.pool, id)).status).toBe('COMPLETED');
  });

  it('validates steps: unknown step, approval gate, stale attempts and approval-required runs', async () => {
    await control.markRunning(id);
    await expectCode(control.markStepRunning(id, 'nope', 1), 'STEP_NOT_FOUND');
    await expectCode(control.markStepRunning(id, 'log', 0), 'INVALID_ATTEMPT');
    // The approval-required step cannot run before an approval (defence in depth).
    await expectCode(control.markStepRunning(id, 'deploy', 1), 'APPROVAL_REQUIRED');
    await expectCode(control.markWaitingForApproval(id, 'log', NOT_FOUND_ID), 'STEP_APPROVAL_NOT_REQUIRED');

    await control.markStepRunning(id, 'log', 1);
    await control.recordStepResult({ executionId: id, stepId: 'log', attempt: 1, outcome: 'failed', failure: { category: 'TRANSIENT', message: 'flaky' } });
    expect(await stepStatuses(ctx.pool, id)).toMatchObject({ log: 'FAILED' });
    // A new logical attempt may start; an older one may not.
    await control.markStepRunning(id, 'log', 2);
    await expectCode(control.markStepRunning(id, 'log', 1), 'INVALID_STATE_TRANSITION');
    // A result for a stale attempt is rejected.
    await expectCode(
      control.recordStepResult({ executionId: id, stepId: 'log', attempt: 3, outcome: 'succeeded', output: {} }),
      'INVALID_STATE_TRANSITION',
    );
    const ok = await control.recordStepResult({ executionId: id, stepId: 'log', attempt: 2, outcome: 'succeeded', output: { logged: true } });
    expect(ok).toEqual({ applied: true, duplicate: null });
    await expectCode(control.markStepRunning(id, 'log', 3), 'INVALID_STATE_TRANSITION'); // SUCCEEDED is final
  });

  it('dedupes step results: identical duplicates ignored, conflicting ones not applied and audited as security events', async () => {
    await control.markRunning(id);
    await control.markStepRunning(id, 'log', 1);
    const result = { executionId: id, stepId: 'log', attempt: 1, outcome: 'succeeded' as const, output: { logged: true, length: 5 } };
    expect(await control.recordStepResult(result)).toEqual({ applied: true, duplicate: null });
    expect(await control.recordStepResult({ ...result, output: { length: 5, logged: true } })).toEqual({ applied: false, duplicate: 'identical' });
    expect(await control.recordStepResult({ ...result, output: { logged: true, length: 999 } })).toEqual({
      applied: false,
      duplicate: 'conflicting',
    });
    expect(await control.recordStepResult({ ...result, outcome: 'failed' })).toEqual({ applied: false, duplicate: 'conflicting' });

    const { rows } = await ctx.pool.query(`select output from execution_steps where execution_id = $1 and step_id = 'log'`, [id]);
    expect(rows[0].output).toEqual({ logged: true, length: 5 });
    const { rows: results } = await ctx.pool.query(`select count(*)::int as n from execution_step_results where execution_id = $1`, [id]);
    expect(results[0].n).toBe(1);
    const conflicts = (await auditActions(ctx.pool, id)).filter((a) => a.action === 'execution.step_result_conflict');
    expect(conflicts).toHaveLength(2);
    expect(conflicts[0]).toMatchObject({ severity: 'security', outcome: 'denied' });
    expect(conflicts[0]!.metadata).toMatchObject({ stepId: 'log', attempt: 1 });

    // Even after the execution is terminal, a duplicate delivery is still classified, not rejected.
    await control.completeExecution(id);
    expect(await control.recordStepResult(result)).toEqual({ applied: false, duplicate: 'identical' });
  });

  describe('recordStepResult is one transaction (Medium-1: a failed recording leaves nothing behind)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function storedResults(): Promise<number> {
      const { rows } = await ctx.pool.query(`select count(*)::int as n from execution_step_results where execution_id = $1`, [id]);
      return rows[0].n as number;
    }

    it('a first result whose transaction fails part-way stores nothing; the retry records it once', async () => {
      await control.markRunning(id);
      await control.markStepRunning(id, 'log', 1);
      const result = { executionId: id, stepId: 'log', attempt: 1, outcome: 'succeeded' as const, output: { logged: true, length: 5 } };
      // The result row and the step update are written before the log insert fails: all must roll back.
      await expect(
        control.recordStepResult({ ...result, logs: [{ level: 'loud' as never, message: 'x' }] }),
      ).rejects.toMatchObject({ code: 'INVALID_LOG_LEVEL' });
      expect(await storedResults()).toBe(0);
      expect((await stepStatuses(ctx.pool, id)).log).toBe('RUNNING');

      expect(await control.recordStepResult(result)).toEqual({ applied: true, duplicate: null });
      expect(await control.recordStepResult(result)).toEqual({ applied: false, duplicate: 'identical' });
      expect(await storedResults()).toBe(1);
    });

    it('a conflicting duplicate whose transaction fails AFTER its audit row was written is rolled back; the retry audits once', async () => {
      await control.markRunning(id);
      await control.markStepRunning(id, 'log', 1);
      const result = { executionId: id, stepId: 'log', attempt: 1, outcome: 'succeeded' as const, output: { logged: true, length: 5 } };
      await control.recordStepResult(result);
      const audit = ctx.app.get(AuditService);
      const original = audit.record.bind(audit);
      let visibleInsideTransaction = -1;
      vi.spyOn(audit, 'record').mockImplementationOnce(async (input: AuditRecordInput, tx?: unknown) => {
        await original(input, tx as Tx); // the audit row IS written, inside the recording transaction...
        const r = await (tx as Tx).execute(
          sql`select count(*)::int as n from audit_events where action = 'execution.step_result_conflict' and target_id = ${id}`,
        );
        visibleInsideTransaction = Number(r.rows[0]!.n);
        throw new Error('failure after the audit write'); // ...then the transaction fails
      });

      const conflicting = { ...result, output: { logged: true, length: 999 } };
      await expect(control.recordStepResult(conflicting)).rejects.toThrow('failure after the audit write');
      expect(visibleInsideTransaction).toBe(1);
      const conflicts = async () => (await auditActions(ctx.pool, id)).filter((a) => a.action === 'execution.step_result_conflict');
      expect(await conflicts()).toHaveLength(0); // rolled back with the transaction
      expect(await storedResults()).toBe(1);

      expect(await control.recordStepResult(conflicting)).toEqual({ applied: false, duplicate: 'conflicting' });
      expect(await conflicts()).toHaveLength(1);
      const { rows } = await ctx.pool.query(`select output from execution_steps where execution_id = $1 and step_id = 'log'`, [id]);
      expect(rows[0].output).toEqual({ logged: true, length: 5 }); // first result wins
    });

    it('a recording blocked on the execution row lock ends with lock_timeout (bounded), stores nothing, and the retry records once', async () => {
      await control.markRunning(id);
      await control.markStepRunning(id, 'log', 1);
      const result = { executionId: id, stepId: 'log', attempt: 1, outcome: 'succeeded' as const, output: { logged: true, length: 5 } };
      const holder = await ctx.pool.connect();
      try {
        await holder.query('begin');
        await holder.query('select id from executions where id = $1 for update', [id]);
        const started = Date.now();
        const error = await control.recordStepResult(result).then(
          () => null,
          (e: unknown) => e,
        );
        const elapsed = Date.now() - started;
        expect(error).toMatchObject({ cause: { code: '55P03' } }); // lock_not_available
        expect(elapsed).toBeGreaterThanOrEqual(CONTROL_PLANE_WRITE_BOUNDS.lockTimeoutMs - 100);
        expect(elapsed).toBeLessThan(CONTROL_PLANE_WRITE_BOUNDS.deadlineMs);
        await holder.query('commit');
      } finally {
        await holder.query('rollback').catch(() => undefined); // never return a client with an open transaction
        holder.release();
      }
      expect(await storedResults()).toBe(0);
      expect(await control.recordStepResult(result)).toEqual({ applied: true, duplicate: null });
      expect(await storedResults()).toBe(1);
    });

    it('appendLog is bounded the same way (lock on the execution row → lock_timeout, nothing written)', async () => {
      const holder = await ctx.pool.connect();
      try {
        await holder.query('begin');
        await holder.query('select id from executions where id = $1 for update', [id]);
        await expect(control.appendLog(id, 'log', 'warn', 'retrying')).rejects.toMatchObject({ cause: { code: '55P03' } });
        await holder.query('commit');
      } finally {
        await holder.query('rollback').catch(() => undefined); // never return a client with an open transaction
        holder.release();
      }
      const { rows } = await ctx.pool.query(`select count(*)::int as n from execution_logs where execution_id = $1 and message = 'retrying'`, [id]);
      expect(rows[0].n).toBe(0);
    });
  });

  it('handles concurrent deliveries of the same result exactly once', async () => {
    await control.markRunning(id);
    await control.markStepRunning(id, 'log', 1);
    const result = { executionId: id, stepId: 'log', attempt: 1, outcome: 'succeeded' as const, output: { n: 1 } };
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => control.recordStepResult(result)));
    expect(outcomes.filter((o) => o.applied)).toHaveLength(1);
    expect(outcomes.filter((o) => o.duplicate === 'identical')).toHaveLength(5);
  });

  // ADR-021 security re-review: exactly-once recording must hold for concurrent conflicting deliveries, late
  // first deliveries, cross-execution deliveries and at the database level, not only in application code.
  it('records one of several concurrent conflicting results and audits the rest', async () => {
    await control.markRunning(id);
    await control.markStepRunning(id, 'log', 1);
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, (_, n) =>
        control.recordStepResult({ executionId: id, stepId: 'log', attempt: 1, outcome: 'succeeded', output: { n } }),
      ),
    );
    expect(outcomes.filter((o) => o.applied)).toHaveLength(1);
    expect(outcomes.filter((o) => o.duplicate === 'conflicting')).toHaveLength(4);
    const { rows } = await ctx.pool.query(`select count(*)::int as n from execution_step_results where execution_id = $1`, [id]);
    expect(rows[0].n).toBe(1);
    expect((await auditActions(ctx.pool, id)).filter((a) => a.action === 'execution.step_result_conflict')).toHaveLength(4);
  });

  it('refuses a first result that arrives after the execution became terminal; nothing is recorded', async () => {
    await control.markRunning(id);
    await control.markStepRunning(id, 'log', 1);
    await control.markTimedOut(id, { reason: 'activity timeout', stepId: 'log' });
    await expectCode(
      control.recordStepResult({ executionId: id, stepId: 'log', attempt: 1, outcome: 'succeeded', output: {} }),
      'INVALID_STATE_TRANSITION',
    );
    const { rows } = await ctx.pool.query(`select count(*)::int as n from execution_step_results where execution_id = $1`, [id]);
    expect(rows[0].n).toBe(0);
    expect(await executionRow(ctx.pool, id)).toMatchObject({ status: 'TIMED_OUT' });
  });

  it('refuses a result addressed to another execution whose step is not running', async () => {
    await control.markRunning(id);
    await control.markStepRunning(id, 'log', 1);
    const other = await startExecution(owner, wf);
    await control.markRunning(other);
    await expectCode(
      control.recordStepResult({ executionId: other, stepId: 'log', attempt: 1, outcome: 'succeeded', output: {} }),
      'INVALID_STATE_TRANSITION',
    );
    await expectCode(
      control.recordStepResult({ executionId: NOT_FOUND_ID, stepId: 'log', attempt: 1, outcome: 'succeeded', output: {} }),
      'EXECUTION_NOT_FOUND',
    );
    expect(await stepStatuses(ctx.pool, id)).toMatchObject({ log: 'RUNNING' });
    const { rows } = await ctx.pool.query(`select count(*)::int as n from execution_step_results`);
    expect(rows[0].n).toBe(0);
  });

  it('enforces one result per (execution, step, attempt) in PostgreSQL itself', async () => {
    await control.markRunning(id);
    await control.markStepRunning(id, 'log', 1);
    await control.recordStepResult({ executionId: id, stepId: 'log', attempt: 1, outcome: 'succeeded', output: {} });
    // Bypasses the service: the unique index must refuse a second row even if application code were wrong.
    await expect(
      ctx.pool.query(
        `insert into execution_step_results (execution_id, step_id, attempt, outcome, result_hash) values ($1, 'log', 1, 'succeeded', 'x')`,
        [id],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('failExecution marks the failing step FAILED and later steps SKIPPED; notifies the initiator once', async () => {
    await control.markRunning(id);
    await control.markStepRunning(id, 'log', 1);
    await control.failExecution(id, { category: 'PERMANENT', reason: 'bad input', stepId: 'log' });
    expect(await stepStatuses(ctx.pool, id)).toEqual({ log: 'FAILED', deploy: 'SKIPPED' });
    expect(await executionRow(ctx.pool, id)).toMatchObject({ status: 'FAILED', failure_category: 'PERMANENT', failure_reason: 'bad input' });
    const failed = (await auditActions(ctx.pool, id)).find((a) => a.action === 'execution.failed');
    expect(failed).toMatchObject({ severity: 'warning', outcome: 'failure' });
    const { rows } = await ctx.pool.query(`select recipient_id, link from notifications where kind = 'execution.failed'`);
    expect(rows).toEqual([{ recipient_id: ownerId, link: `/executions/${id}` }]);
  });

  it('APPROVAL_REJECTED fails the waiting step and execution', async () => {
    await toWaiting();
    await control.failExecution(id, { category: 'APPROVAL_REJECTED', reason: 'Rejected: not today', stepId: 'deploy' });
    expect(await stepStatuses(ctx.pool, id)).toEqual({ log: 'SUCCEEDED', deploy: 'FAILED' });
    expect(await executionRow(ctx.pool, id)).toMatchObject({ status: 'FAILED', failure_category: 'APPROVAL_REJECTED', pending_approval_id: null });
  });

  it('markTimedOut while waiting for approval records APPROVAL_TIMED_OUT and audits execution.timed_out', async () => {
    await toWaiting();
    await control.markTimedOut(id, { reason: 'No decision within 24 h', stepId: 'deploy' });
    expect(await executionRow(ctx.pool, id)).toMatchObject({ status: 'TIMED_OUT', failure_category: 'APPROVAL_TIMED_OUT' });
    expect(await stepStatuses(ctx.pool, id)).toEqual({ log: 'SUCCEEDED', deploy: 'FAILED' });
    const audit = (await auditActions(ctx.pool, id)).find((a) => a.action === 'execution.timed_out');
    expect(audit).toMatchObject({ severity: 'warning' });
    await control.markTimedOut(id, { reason: 'again' }); // repeat no-op
  });

  it('markTimedOut for a running step records TIMEOUT', async () => {
    await control.markRunning(id);
    await control.markStepRunning(id, 'log', 1);
    await control.markTimedOut(id, { reason: 'activity timeout', stepId: 'log' });
    expect(await executionRow(ctx.pool, id)).toMatchObject({ status: 'TIMED_OUT', failure_category: 'TIMEOUT' });
    expect(await stepStatuses(ctx.pool, id)).toEqual({ log: 'FAILED', deploy: 'SKIPPED' });
  });

  it('markCancelled after a cancel request cancels the running step, skips the rest and cancels pending approvals', async () => {
    const approvalId = await toWaiting();
    await owner.agent.post(`/api/v1/executions/${id}/cancel`).set(CSRF_HEADER, owner.csrf).expect(202);
    const { rows: afterRequest } = await ctx.pool.query('select status from approval_requests where id = $1', [approvalId]);
    expect(afterRequest[0].status).toBe('CANCELLED');
    await control.markCancelled(id);
    await control.markCancelled(id);
    expect(await executionRow(ctx.pool, id)).toMatchObject({ status: 'CANCELLED', pending_approval_id: null });
    expect(await stepStatuses(ctx.pool, id)).toEqual({ log: 'SUCCEEDED', deploy: 'CANCELLED' });
    expect((await auditActions(ctx.pool, id)).filter((a) => a.action === 'execution.cancelled')).toHaveLength(1);
    // The interpreter cannot resume a cancelled execution.
    await expectCode(control.resumeAfterApproval(id, 'deploy'), 'INVALID_STATE_TRANSITION');
  });

  it('a result arriving while CANCELLING is still recorded; CANCELLING → COMPLETED is allowed', async () => {
    await control.markRunning(id);
    await control.markStepRunning(id, 'log', 1);
    await owner.agent.post(`/api/v1/executions/${id}/cancel`).set(CSRF_HEADER, owner.csrf).expect(202);
    expect(await control.recordStepResult({ executionId: id, stepId: 'log', attempt: 1, outcome: 'succeeded', output: {} })).toMatchObject({
      applied: true,
    });
    await expectCode(control.markStepRunning(id, 'deploy', 1), 'INVALID_STATE_TRANSITION');
    await control.completeExecution(id);
    expect((await executionRow(ctx.pool, id)).status).toBe('COMPLETED');
  });

  it('bounds logs: 1000 characters per entry and 2000 entries per execution with one warning', async () => {
    await control.appendLog(id, null, 'info', 'x'.repeat(5000));
    const { rows: first } = await ctx.pool.query('select message from execution_logs where execution_id = $1', [id]);
    expect(first[0].message).toHaveLength(LOG_LIMITS.maxMessageLength);

    // Fast-forward the counter to just below the limit, then append past it.
    await ctx.pool.query('update executions set log_count = $2 where id = $1', [id, LOG_LIMITS.maxEntriesPerExecution - 2]);
    await Promise.all(Array.from({ length: 6 }, (_, i) => control.appendLog(id, 'log', 'info', `entry ${i}`)));
    const { rows } = await ctx.pool.query(
      'select level, message, step_id from execution_logs where execution_id = $1 order by id',
      [id],
    );
    // 1 long entry + 1 normal entry (slot 1999) + 1 warning (slot 2000); 4 dropped.
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.message === LOG_LIMIT_WARNING)).toEqual([{ level: 'warn', message: LOG_LIMIT_WARNING, step_id: null }]);
    expect((await executionRow(ctx.pool, id)).log_count).toBe(LOG_LIMITS.maxEntriesPerExecution);
    await control.appendLog(id, null, 'error', 'dropped');
    const { rows: after } = await ctx.pool.query('select count(*)::int as n from execution_logs where execution_id = $1', [id]);
    expect(after[0].n).toBe(3);

    await expectCode(control.appendLog(NOT_FOUND_ID, null, 'info', 'x'), 'EXECUTION_NOT_FOUND');
    await expectCode(control.appendLog(id, null, 'debug' as never, 'x'), 'INVALID_LOG_LEVEL');
  });
});
