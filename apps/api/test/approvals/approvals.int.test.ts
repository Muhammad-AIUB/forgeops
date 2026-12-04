import { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import {
  CSRF_HEADER,
  type ApprovalDto,
  type SignalDeliveryOverviewDto,
  type SignalRetryResultDto,
  type SystemHealthDto,
} from '@forgeops/contracts';
import { AppError } from '../../src/common/errors/app-error';
import { ApprovalsService, type CreateApprovalRequestInput } from '../../src/modules/approvals/approvals.service';
import { ExecutionControlService } from '../../src/modules/execution/execution-control.service';
import { TemporalGateway } from '../../src/modules/execution/temporal/temporal-gateway';
import { createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';
import {
  auditActions,
  createPublishedWorkflow,
  executionRow,
  FakeTemporalGateway,
  startExecution,
  temporalDown,
  type WorkflowFixture,
} from '../execution/fixtures';

describe('Approvals', () => {
  let ctx: TestContext;
  const gateway = new FakeTemporalGateway();
  let control: ExecutionControlService;
  let approvals: ApprovalsService;
  let initiator: Session; // Owner who started the execution
  let approver: Session; // another Owner
  let third: Session; // a third Owner
  let operator: Session;
  let ids: Record<'initiator' | 'approver' | 'third' | 'operator' | 'inactive', string>;
  let wf: WorkflowFixture;
  let executionId: string;
  let approvalId: string;

  const post = (s: Session, path: string) => s.agent.post(`/api/v1${path}`).set(CSRF_HEADER, s.csrf);

  /** Redelivery options that consider every undelivered decision immediately. */
  const NOW = { minAgeMs: 0, retryAfterMs: 0 };

  /**
   * Signals sent so far, once every post-commit delivery attempt has finished. Decisions no longer wait for
   * the signal (L4.1), so assertions synchronise on the tracked attempts instead of sleeping.
   */
  async function sentSignals(): Promise<FakeTemporalGateway['signals']> {
    await approvals.settleSignalDeliveries();
    return gateway.signals;
  }

  async function signalState(id: string): Promise<{ status: string; decidedBy: string | null; delivered: boolean; attempts: number }> {
    await approvals.settleSignalDeliveries();
    const { rows } = await ctx.pool.query(
      `select status, decided_by, signal_delivered_at is not null as delivered, signal_attempts from approval_requests where id = $1`,
      [id],
    );
    return { status: rows[0].status, decidedBy: rows[0].decided_by, delivered: rows[0].delivered, attempts: rows[0].signal_attempts };
  }

  async function countRows(sqlText: string, params: unknown[] = []): Promise<number> {
    const { rows } = await ctx.pool.query(sqlText, params);
    return rows[0].n as number;
  }

  /**
   * Real PostgreSQL contention: a separate connection holds a row lock (`lockSql`, FOR UPDATE) while the
   * operations start, so they all queue on that lock; it is released once `waiters` backends are waiting.
   */
  async function contend(lockSql: string, lockParams: readonly unknown[], waiters: number, start: () => Array<Promise<unknown>>): Promise<unknown[]> {
    const blocker = new Client({ connectionString: inject('databaseUrl') });
    await blocker.connect();
    try {
      await blocker.query('begin');
      await blocker.query(lockSql, [...lockParams]);
      const running = start();
      const settled = Promise.allSettled(running); // never leave a rejection unobserved while waiting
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
      await settled;
      return await Promise.all(running);
    } finally {
      await blocker.end();
    }
  }

  const lockApproval = (id: string) => [`select id from approval_requests where id = $1 for update`, [id]] as const;

  function requestInput(overrides: Partial<CreateApprovalRequestInput> = {}): CreateApprovalRequestInput {
    return {
      executionId,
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
      ...overrides,
    };
  }

  beforeAll(async () => {
    // L4.3 thresholds set through validated configuration (defaults: 900 s, 5 attempts).
    ctx = await startTestApp({ APPROVAL_SIGNAL_STUCK_AFTER_SECONDS: '120', APPROVAL_SIGNAL_ATTENTION_ATTEMPTS: '3' }, [
      { provide: TemporalGateway, useValue: gateway },
    ]);
    control = ctx.app.get(ExecutionControlService);
    approvals = ctx.app.get(ApprovalsService);
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await approvals.settleSignalDeliveries(); // nothing from a previous test may write after the reset
    gateway.reset();
    await resetDatabase(ctx.pool);
    ids = {
      initiator: (await createUser(ctx.pool, { email: 'ann@example.test', role: 'OWNER', displayName: 'Ann Owner' })).id,
      approver: (await createUser(ctx.pool, { email: 'bob@example.test', role: 'OWNER', displayName: 'Bob Owner' })).id,
      third: (await createUser(ctx.pool, { email: 'cat@example.test', role: 'OWNER', displayName: 'Cat Owner' })).id,
      operator: (await createUser(ctx.pool, { email: 'op@example.test', role: 'OPERATOR', displayName: 'Oscar Operator' })).id,
      inactive: (await createUser(ctx.pool, { email: 'old@example.test', role: 'OWNER', active: false })).id,
    };
    initiator = await login(ctx.app, 'ann@example.test');
    approver = await login(ctx.app, 'bob@example.test');
    third = await login(ctx.app, 'cat@example.test');
    operator = await login(ctx.app, 'op@example.test');
    wf = await createPublishedWorkflow(ctx.pool, ids.initiator);
    executionId = await startExecution(initiator, wf);
    await control.markRunning(executionId);
    await control.markStepRunning(executionId, 'log', 1);
    await control.recordStepResult({ executionId, stepId: 'log', attempt: 1, outcome: 'succeeded', output: { logged: true, length: 5 } });
    ({ approvalId } = await approvals.createApprovalRequest(requestInput()));
    await control.markWaitingForApproval(executionId, 'deploy', approvalId);
  });

  describe('createApprovalRequest', () => {
    it('is idempotent per execution + step and notifies active Owners except the requester exactly once', async () => {
      const again = await approvals.createApprovalRequest(requestInput());
      expect(again.approvalId).toBe(approvalId);
      const { rows } = await ctx.pool.query(`select count(*)::int as n from approval_requests`);
      expect(rows[0].n).toBe(1);
      const { rows: notes } = await ctx.pool.query(
        `select recipient_id, link from notifications where kind = 'approval.requested' order by recipient_id`,
      );
      expect(notes.map((n) => n.recipient_id).sort()).toEqual([ids.approver, ids.third].sort());
      expect(notes.every((n) => n.link === `/approvals/${approvalId}`)).toBe(true);
      expect((await auditActions(ctx.pool, approvalId)).map((a) => a.action)).toEqual(['approval.requested']);
    });

    it('takes execution data from Execution and rejects a wrong requester or a step without approval', async () => {
      await expect(approvals.createApprovalRequest(requestInput({ stepId: 'log' }))).rejects.toMatchObject({ code: 'STEP_APPROVAL_NOT_REQUIRED' });
      await expect(approvals.createApprovalRequest(requestInput({ stepId: 'ghost' }))).rejects.toMatchObject({ code: 'STEP_NOT_FOUND' });
      await expect(approvals.createApprovalRequest(requestInput({ requestedBy: ids.approver }))).rejects.toMatchObject({
        code: 'APPROVAL_REQUESTER_MISMATCH',
      });
      await expect(
        approvals.createApprovalRequest(requestInput({ executionId: '00000000-0000-4000-8000-000000000000' })),
      ).rejects.toMatchObject({ code: 'EXECUTION_NOT_FOUND' });
    });
  });

  describe('read', () => {
    it('computes canDecide and cannotDecideReason for the caller', async () => {
      const asApprover = (await approver.agent.get(`/api/v1/approvals/${approvalId}`).expect(200)).body as ApprovalDto;
      expect(asApprover).toMatchObject({
        id: approvalId,
        executionId,
        status: 'PENDING',
        stepId: 'deploy',
        risk: 'high',
        simulated: true,
        stepInputs: { environment: 'staging', version: 'v1.0.0' },
        requestedBy: ids.initiator,
        requestedByName: 'Ann Owner',
        canDecide: true,
        cannotDecideReason: null,
      });
      const asInitiator = (await initiator.agent.get(`/api/v1/approvals/${approvalId}`).expect(200)).body as ApprovalDto;
      expect(asInitiator.canDecide).toBe(false);
      expect(asInitiator.cannotDecideReason).toMatch(/another Owner/);
      const asOperator = (await operator.agent.get(`/api/v1/approvals/${approvalId}`).expect(200)).body as ApprovalDto;
      expect(asOperator.canDecide).toBe(false);
      expect(asOperator.cannotDecideReason).toMatch(/Only Owners/);
    });

    it('lists pending first, filters by status and execution, and 404s bad ids', async () => {
      // A second execution whose approval is already decided.
      const other = await startExecution(third, wf);
      await control.markRunning(other);
      await control.markStepRunning(other, 'log', 1);
      await control.recordStepResult({ executionId: other, stepId: 'log', attempt: 1, outcome: 'succeeded', output: {} });
      const { approvalId: decidedId } = await approvals.createApprovalRequest(
        requestInput({ executionId: other, requestedBy: ids.third }),
      );
      await control.markWaitingForApproval(other, 'deploy', decidedId);
      await post(approver, `/approvals/${decidedId}/approve`).send({}).expect(200);

      const list = await operator.agent.get('/api/v1/approvals').expect(200);
      expect(list.body.total).toBe(2);
      expect(list.body.items.map((a: ApprovalDto) => a.id)).toEqual([approvalId, decidedId]);
      const pending = await operator.agent.get('/api/v1/approvals?status=PENDING').expect(200);
      expect(pending.body.items.map((a: ApprovalDto) => a.id)).toEqual([approvalId]);
      const approved = await operator.agent.get('/api/v1/approvals?status=APPROVED').expect(200);
      expect(approved.body.items[0]).toMatchObject({ id: decidedId, decidedBy: ids.approver, decidedByName: 'Bob Owner' });
      const byExecution = await operator.agent.get(`/api/v1/approvals?executionId=${other}`).expect(200);
      expect(byExecution.body.total).toBe(1);
      await operator.agent.get('/api/v1/approvals?status=NOPE').expect(400);
      await operator.agent.get('/api/v1/approvals/not-a-uuid').expect(404);
      const missing = await operator.agent.get('/api/v1/approvals/00000000-0000-4000-8000-000000000000');
      expect(missing.status).toBe(404);
      expect(missing.body.code).toBe('APPROVAL_NOT_FOUND');
      await request(ctx.app.getHttpServer()).get('/api/v1/approvals').expect(401);
    });
  });

  describe('decide', () => {
    it('approves: records the decision, audits, notifies the requester and signals through Execution', async () => {
      const res = await post(approver, `/approvals/${approvalId}/approve`).send({ comment: 'ship it' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'APPROVED', decidedBy: ids.approver, canDecide: false });
      expect(await sentSignals()).toEqual([
        {
          executionId,
          signal: { approvalId, stepId: 'deploy', decision: 'APPROVED', decidedBy: ids.approver, reason: null },
        },
      ]);
      const audit = (await auditActions(ctx.pool, approvalId)).find((a) => a.action === 'approval.approved');
      expect(audit).toMatchObject({ severity: 'info', outcome: 'success' });
      expect(audit!.metadata).toMatchObject({ executionId, comment: 'ship it' });
      const { rows } = await ctx.pool.query(`select recipient_id, link from notifications where kind = 'approval.approved'`);
      expect(rows).toEqual([{ recipient_id: ids.initiator, link: `/executions/${executionId}` }]);

      // Duplicate decisions are rejected and change nothing.
      const dup = await post(third, `/approvals/${approvalId}/approve`).send({});
      expect(dup.status).toBe(409);
      expect(dup.body.code).toBe('APPROVAL_ALREADY_DECIDED');
      const flip = await post(approver, `/approvals/${approvalId}/reject`).send({ reason: 'changed my mind' });
      expect(flip.status).toBe(409);
      expect(await sentSignals()).toHaveLength(1);
    });

    it('rejects: requires a reason, audits it and signals REJECTED', async () => {
      const none = await post(approver, `/approvals/${approvalId}/reject`).send({});
      expect(none.status).toBe(400);
      expect(none.body.code).toBe('VALIDATION_FAILED');
      await post(approver, `/approvals/${approvalId}/reject`).send({ reason: '  ' }).expect(400);
      await post(approver, `/approvals/${approvalId}/reject`).send({ reason: 'no', extra: true }).expect(400);
      const res = await post(approver, `/approvals/${approvalId}/reject`).send({ reason: 'Freeze window' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'REJECTED', reason: 'Freeze window' });
      expect((await sentSignals())[0]!.signal).toMatchObject({ decision: 'REJECTED', reason: 'Freeze window' });
      const audit = (await auditActions(ctx.pool, approvalId)).find((a) => a.action === 'approval.rejected');
      expect(audit!.metadata).toMatchObject({ reason: 'Freeze window' });
      const { rows } = await ctx.pool.query(`select recipient_id from notifications where kind = 'approval.rejected'`);
      expect(rows).toEqual([{ recipient_id: ids.initiator }]);
    });

    it('blocks self-approval (403) and records a security audit event', async () => {
      const res = await post(initiator, `/approvals/${approvalId}/approve`).send({});
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('SELF_APPROVAL_FORBIDDEN');
      await post(initiator, `/approvals/${approvalId}/reject`).send({ reason: 'self reject' }).expect(403);
      const denied = (await auditActions(ctx.pool, approvalId)).filter((a) => a.outcome === 'denied');
      expect(denied).toHaveLength(2);
      expect(denied.every((a) => a.severity === 'security')).toBe(true);
      const { rows } = await ctx.pool.query('select status from approval_requests where id = $1', [approvalId]);
      expect(rows[0].status).toBe('PENDING');
      expect(await sentSignals()).toHaveLength(0);
    });

    it('blocks Operators (403) and requires CSRF', async () => {
      const res = await post(operator, `/approvals/${approvalId}/approve`).send({});
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      await approver.agent.post(`/api/v1/approvals/${approvalId}/approve`).send({}).expect(403);
      await post(approver, `/approvals/00000000-0000-4000-8000-000000000000/approve`).send({}).expect(404);
      expect(await sentSignals()).toHaveLength(0);
    });

    it('concurrent approve and reject produce exactly one winner', async () => {
      const results = await Promise.all([
        post(approver, `/approvals/${approvalId}/approve`).send({}),
        post(third, `/approvals/${approvalId}/reject`).send({ reason: 'race reject' }),
        post(approver, `/approvals/${approvalId}/approve`).send({}),
        post(third, `/approvals/${approvalId}/approve`).send({}),
      ]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 409, 409, 409]);
      expect(results.filter((r) => r.status === 409).every((r) => r.body.code === 'APPROVAL_ALREADY_DECIDED')).toBe(true);
      expect(await sentSignals()).toHaveLength(1);
      const decisions = (await auditActions(ctx.pool, approvalId)).filter((a) => a.action !== 'approval.requested');
      expect(decisions).toHaveLength(1);
    });

    it('rejects decisions on expired approvals (409) and shows them as EXPIRED', async () => {
      await ctx.pool.query(`update approval_requests set expires_at = now() - interval '1 second' where id = $1`, [approvalId]);
      const res = await post(approver, `/approvals/${approvalId}/approve`).send({});
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('APPROVAL_EXPIRED');
      const dto = (await approver.agent.get(`/api/v1/approvals/${approvalId}`).expect(200)).body as ApprovalDto;
      expect(dto).toMatchObject({ status: 'EXPIRED', canDecide: false, cannotDecideReason: 'This approval has expired.' });
      expect((await approver.agent.get('/api/v1/approvals?status=PENDING')).body.total).toBe(0);
      expect((await approver.agent.get('/api/v1/approvals?status=EXPIRED')).body.total).toBe(1);

      await approvals.expireApproval(approvalId);
      await approvals.expireApproval(approvalId);
      const { rows } = await ctx.pool.query('select status from approval_requests where id = $1', [approvalId]);
      expect(rows[0].status).toBe('EXPIRED');
      expect((await auditActions(ctx.pool, approvalId)).filter((a) => a.action === 'approval.expired')).toHaveLength(1);
      await expect(approvals.expireApproval('00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ code: 'APPROVAL_NOT_FOUND' });
    });

    it('rejects a decision after the execution was cancelled', async () => {
      await post(approver, `/executions/${executionId}/cancel`).send().expect(202);
      const res = await post(approver, `/approvals/${approvalId}/approve`).send({});
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('APPROVAL_ALREADY_DECIDED');
      const dto = (await approver.agent.get(`/api/v1/approvals/${approvalId}`).expect(200)).body as ApprovalDto;
      expect(dto.status).toBe('CANCELLED');
      expect(await sentSignals()).toHaveLength(0);
    });

    it('rolls the decision back when the execution is no longer waiting (409)', async () => {
      // The execution moved on without ending (still active), so the request itself is still PENDING.
      await control.resumeAfterApproval(executionId, 'deploy');
      const res = await post(approver, `/approvals/${approvalId}/approve`).send({});
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('EXECUTION_NOT_WAITING_FOR_APPROVAL');
      const { rows } = await ctx.pool.query('select status from approval_requests where id = $1', [approvalId]);
      expect(rows[0].status).toBe('PENDING');
      const { rows: notes } = await ctx.pool.query(`select count(*)::int as n from notifications where kind = 'approval.approved'`);
      expect(notes[0].n).toBe(0);
    });

    it('once the execution has ended, its pending request is CANCELLED and cannot be decided (L4.5)', async () => {
      await control.failExecution(executionId, { category: 'INFRASTRUCTURE', reason: 'worker lost' });
      const { rows } = await ctx.pool.query('select status, decided_by, reason from approval_requests where id = $1', [approvalId]);
      expect(rows[0]).toEqual({ status: 'CANCELLED', decided_by: null, reason: 'The execution ended (FAILED) before a decision was made.' });
      const res = await post(approver, `/approvals/${approvalId}/approve`).send({});
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'APPROVAL_ALREADY_DECIDED', details: { status: 'CANCELLED' } });
      const { rows: notes } = await ctx.pool.query(`select count(*)::int as n from notifications where kind = 'approval.approved'`);
      expect(notes[0].n).toBe(0);
    });

    it('keeps a committed decision when Temporal cannot be signalled and redelivers the signal later (L4)', async () => {
      gateway.failSignal = temporalDown();
      const res = await post(approver, `/approvals/${approvalId}/approve`).send({});
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'APPROVED', decidedBy: ids.approver });
      expect(await sentSignals()).toHaveLength(0);
      expect(await signalState(approvalId)).toMatchObject({ status: 'APPROVED', delivered: false, attempts: 1 });
      expect((await auditActions(ctx.pool, approvalId)).filter((a) => a.action === 'approval.approved')).toHaveLength(1);
      // Execution state changes only when the interpreter resumes it.
      expect((await executionRow(ctx.pool, executionId)).status).toBe('WAITING_FOR_APPROVAL');

      // Too recent for the default scan: the deciding request owns the first attempt.
      expect(await approvals.redeliverPendingDecisions()).toEqual({ delivered: 0, notNeeded: 0, failed: 0 });
      // Still down: counted, kept for later.
      expect(await approvals.redeliverPendingDecisions(NOW)).toEqual({ delivered: 0, notNeeded: 0, failed: 1 });
      expect(await signalState(approvalId)).toMatchObject({ delivered: false, attempts: 2 });

      await approvals.settleSignalDeliveries(); // the post-commit attempt ran while Temporal was down
      gateway.failSignal = null;
      expect(await approvals.redeliverPendingDecisions(NOW)).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
      expect(await sentSignals()).toEqual([
        { executionId, signal: { approvalId, stepId: 'deploy', decision: 'APPROVED', decidedBy: ids.approver, reason: null } },
      ]);
      expect(await signalState(approvalId)).toMatchObject({ status: 'APPROVED', delivered: true, attempts: 3 });
      expect(await approvals.redeliverPendingDecisions(NOW)).toEqual({ delivered: 0, notNeeded: 0, failed: 0 });
      expect(await sentSignals()).toHaveLength(1);

      // A client retry of the same request (e.g. after its own timeout) changes nothing.
      const retry = await post(approver, `/approvals/${approvalId}/approve`).send({});
      expect(retry.status).toBe(409);
      expect(retry.body).toMatchObject({ code: 'APPROVAL_ALREADY_DECIDED', details: { status: 'APPROVED' } });
      expect((await auditActions(ctx.pool, approvalId)).filter((a) => a.action === 'approval.approved')).toHaveLength(1);
      expect(await sentSignals()).toHaveLength(1);
    });

    it('an Operator-started execution can be approved by any Owner', async () => {
      const opExec = await startExecution(operator, wf);
      await control.markRunning(opExec);
      await control.markStepRunning(opExec, 'log', 1);
      await control.recordStepResult({ executionId: opExec, stepId: 'log', attempt: 1, outcome: 'succeeded', output: {} });
      const { approvalId: opApproval } = await approvals.createApprovalRequest(requestInput({ executionId: opExec, requestedBy: ids.operator }));
      await control.markWaitingForApproval(opExec, 'deploy', opApproval);
      const { rows } = await ctx.pool.query(`select recipient_id from notifications where kind = 'approval.requested' and link = $1`, [
        `/approvals/${opApproval}`,
      ]);
      expect(rows.map((r) => r.recipient_id).sort()).toEqual([ids.initiator, ids.approver, ids.third].sort());
      await post(initiator, `/approvals/${opApproval}/approve`).send({}).expect(200);
    });
  });
  describe('decision atomicity (security review L4, real PostgreSQL contention)', () => {
    const approve = (s: Session) => post(s, `/approvals/${approvalId}/approve`).send({}).then((r) => r);
    const reject = (s: Session, reason: string) => post(s, `/approvals/${approvalId}/reject`).send({ reason }).then((r) => r);
    type Res = Awaited<ReturnType<typeof approve>>;

    /** Decision, audit, notification and signal all describe the same single outcome. */
    async function expectOneConsistentDecision(expected: { decision: 'APPROVED' | 'REJECTED'; decidedBy: string }): Promise<void> {
      expect(await signalState(approvalId)).toMatchObject({ status: expected.decision, decidedBy: expected.decidedBy, delivered: true, attempts: 1 });
      const decisions = (await auditActions(ctx.pool, approvalId)).filter((a) => a.action === 'approval.approved' || a.action === 'approval.rejected');
      expect(decisions.map((a) => a.action)).toEqual([expected.decision === 'APPROVED' ? 'approval.approved' : 'approval.rejected']);
      expect(await countRows(`select count(*)::int as n from notifications where kind in ('approval.approved', 'approval.rejected')`)).toBe(1);
      expect(await sentSignals()).toHaveLength(1);
      expect((await sentSignals())[0]!.signal).toMatchObject({ approvalId, decision: expected.decision, decidedBy: expected.decidedBy });
      expect((await executionRow(ctx.pool, executionId)).status).toBe('WAITING_FOR_APPROVAL');
    }

    it('two concurrent approvals by different Owners: exactly one wins', async () => {
      const [a, b] = (await contend(...lockApproval(approvalId), 2, () => [approve(approver), approve(third)])) as [Res, Res];
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const loser = a.status === 409 ? a : b;
      expect(loser.body).toMatchObject({ code: 'APPROVAL_ALREADY_DECIDED', details: { status: 'APPROVED' } });
      const winner = a.status === 200 ? ids.approver : ids.third;
      await expectOneConsistentDecision({ decision: 'APPROVED', decidedBy: winner });
    });

    it('approve versus reject: one decision, with matching audit, notification and signal', async () => {
      const [a, r] = (await contend(...lockApproval(approvalId), 2, () => [approve(approver), reject(third, 'race reject')])) as [Res, Res];
      expect([a.status, r.status].sort()).toEqual([200, 409]);
      const approvedWon = a.status === 200;
      await expectOneConsistentDecision({
        decision: approvedWon ? 'APPROVED' : 'REJECTED',
        decidedBy: approvedWon ? ids.approver : ids.third,
      });
      expect((approvedWon ? r : a).body.code).toBe('APPROVAL_ALREADY_DECIDED');
    });

    it('duplicate requests from the same Owner: the first decides, the duplicate changes nothing', async () => {
      const [first, second] = (await contend(...lockApproval(approvalId), 2, () => [approve(approver), approve(approver)])) as [Res, Res];
      expect([first.status, second.status].sort()).toEqual([200, 409]);
      const { rows: before } = await ctx.pool.query('select decided_at from approval_requests where id = $1', [approvalId]);
      // A retry after the client gave up waiting is answered from the committed state, too.
      const retry = await approve(approver);
      expect(retry.status).toBe(409);
      expect(retry.body).toMatchObject({ code: 'APPROVAL_ALREADY_DECIDED', details: { status: 'APPROVED' } });
      const { rows: after } = await ctx.pool.query('select decided_at from approval_requests where id = $1', [approvalId]);
      expect(after[0].decided_at).toEqual(before[0].decided_at);
      await expectOneConsistentDecision({ decision: 'APPROVED', decidedBy: ids.approver });
    });

    it.each([
      ['the audit event', 'audit_events', 'insert', `new.action = 'approval.approved'`],
      ['the requester notification', 'notifications', 'insert', `new.kind = 'approval.approved'`],
      ['the decision row itself', 'approval_requests', 'update', `new.status = 'APPROVED'`],
    ])('a database failure writing %s rolls the whole decision back; a retry then succeeds', async (_label, table, event, condition) => {
      await ctx.pool.query(`
        create or replace function l4_test_fail() returns trigger language plpgsql as $$
        begin
          if ${condition} then raise exception 'injected failure (L4 test)'; end if;
          return new;
        end $$`);
      await ctx.pool.query(`create trigger l4_test_fail before ${event} on ${table} for each row execute function l4_test_fail()`);
      try {
        const res = await approve(approver);
        expect(res.status).toBe(500);
        expect(res.body.code).toBe('INTERNAL_ERROR');
        expect(JSON.stringify(res.body)).not.toMatch(/injected failure/);
      } finally {
        await ctx.pool.query(`drop trigger l4_test_fail on ${table}`);
        await ctx.pool.query('drop function l4_test_fail()');
      }
      expect(await signalState(approvalId)).toMatchObject({ status: 'PENDING', decidedBy: null, delivered: false, attempts: 0 });
      expect((await auditActions(ctx.pool, approvalId)).map((a) => a.action)).toEqual(['approval.requested']);
      expect(await countRows(`select count(*)::int as n from notifications where kind = 'approval.approved'`)).toBe(0);
      expect(await sentSignals()).toHaveLength(0);
      expect((await executionRow(ctx.pool, executionId)).status).toBe('WAITING_FOR_APPROVAL');

      await approve(approver).then((r) => expect(r.status).toBe(200));
      await expectOneConsistentDecision({ decision: 'APPROVED', decidedBy: ids.approver });
    });

    it('cancel racing a decision on the execution row: exactly one of them takes effect', async () => {
      const cancel = () => post(third, `/executions/${executionId}/cancel`).send().then((r) => r);
      const [a, c] = (await contend(`select id from executions where id = $1 for update`, [executionId], 2, () => [
        approve(approver),
        cancel(),
      ])) as [Res, Res];
      expect(c.status).toBe(202);
      const actions = (await auditActions(ctx.pool, approvalId)).map((x) => x.action);
      const execution = await executionRow(ctx.pool, executionId);
      expect(execution.status).toBe('CANCELLING');
      if (a.status === 200) {
        // Decision committed first; the cancel then found nothing pending to cancel.
        expect(await signalState(approvalId)).toMatchObject({ status: 'APPROVED', delivered: true });
        expect(actions).toEqual(['approval.requested', 'approval.approved']);
      } else {
        expect(a.status).toBe(409);
        expect(a.body.code).toBe('EXECUTION_NOT_WAITING_FOR_APPROVAL');
        expect(await signalState(approvalId)).toMatchObject({ status: 'CANCELLED', decidedBy: null, delivered: false });
        expect(actions).toEqual(['approval.requested', 'approval.cancelled']);
        expect(await sentSignals()).toHaveLength(0);
      }
    });

    it('a committed decision is redelivered as "not needed" once the execution has moved on', async () => {
      gateway.failSignal = temporalDown();
      await approve(approver).then((r) => expect(r.status).toBe(200));
      // The interpreter learned the decision from the record (approval timer) and resumed without the signal.
      await control.resumeAfterApproval(executionId, 'deploy');
      await approvals.settleSignalDeliveries(); // the post-commit attempt ran while Temporal was down
      gateway.failSignal = null;
      expect(await approvals.redeliverPendingDecisions(NOW)).toEqual({ delivered: 0, notNeeded: 1, failed: 0 });
      expect(await sentSignals()).toHaveLength(0);
      expect(await signalState(approvalId)).toMatchObject({ status: 'APPROVED', delivered: true, attempts: 2 });
      expect((await executionRow(ctx.pool, executionId)).status).toBe('RUNNING');
    });

    describe('approval timeout versus a human decision', () => {
      it('timeout first: the approval is EXPIRED and a later decision is refused without side effects', async () => {
        expect(await approvals.expireApproval(approvalId)).toEqual({ status: 'EXPIRED' });
        const res = await approve(approver);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ code: 'APPROVAL_ALREADY_DECIDED', details: { status: 'EXPIRED' } });
        expect((await auditActions(ctx.pool, approvalId)).map((a) => a.action)).toEqual(['approval.requested', 'approval.expired']);
        expect(await sentSignals()).toHaveLength(0);
        await control.markTimedOut(executionId, { reason: 'Approval timed out', stepId: 'deploy' });
        expect((await executionRow(ctx.pool, executionId)).failure_category).toBe('APPROVAL_TIMED_OUT');
      });

      it('decision first: the timeout reports the committed decision, records no expiry, and the execution resumes', async () => {
        await approve(approver).then((r) => expect(r.status).toBe(200));
        expect(await approvals.expireApproval(approvalId)).toEqual({ status: 'APPROVED' });
        expect(await signalState(approvalId)).toMatchObject({ status: 'APPROVED', decidedBy: ids.approver });
        expect((await auditActions(ctx.pool, approvalId)).map((a) => a.action)).toEqual(['approval.requested', 'approval.approved']);
        // What the interpreter then does (interpreter.int.test.ts covers the workflow side).
        await control.resumeAfterApproval(executionId, 'deploy');
        expect((await executionRow(ctx.pool, executionId)).status).toBe('RUNNING');
      });

      it('true race on the approval row: the outcome, audit trail and signal agree whoever wins', async () => {
        const [res, expiry] = (await contend(...lockApproval(approvalId), 2, () => [approve(approver), approvals.expireApproval(approvalId)])) as [
          Res,
          { status: string },
        ];
        const actions = (await auditActions(ctx.pool, approvalId)).map((a) => a.action);
        const { status } = await signalState(approvalId);
        if (res.status === 200) {
          expect(expiry).toEqual({ status: 'APPROVED' });
          expect(status).toBe('APPROVED');
          expect(actions).toEqual(['approval.requested', 'approval.approved']);
          expect(await sentSignals()).toHaveLength(1);
        } else {
          expect(res.status).toBe(409);
          expect(expiry).toEqual({ status: 'EXPIRED' });
          expect(status).toBe('EXPIRED');
          expect(actions).toEqual(['approval.requested', 'approval.expired']);
          expect(await sentSignals()).toHaveLength(0);
        }
      });
    });
  });

  describe('post-commit signal delivery (L4.1)', () => {
    const approve = (s: Session) => post(s, `/approvals/${approvalId}/approve`).send({}).then((r) => r);
    const expectedSignal = () => ({ executionId, signal: { approvalId, stepId: 'deploy', decision: 'APPROVED', decidedBy: ids.approver, reason: null } });

    async function deliveredAt(id: string): Promise<Date | null> {
      const { rows } = await ctx.pool.query(`select signal_delivered_at from approval_requests where id = $1`, [id]);
      return rows[0].signal_delivered_at;
    }

    /** Makes the last attempt look `ms` old (time travel for the backoff, without sleeping). */
    async function ageLastAttempt(id: string, ms: number): Promise<void> {
      await ctx.pool.query(`update approval_requests set signal_last_attempt_at = now() - $2 * interval '1 millisecond' where id = $1`, [id, ms]);
    }

    /** A BEFORE UPDATE trigger on approval_requests that raises when `condition` holds (injected failure). */
    async function failApprovalUpdatesWhen(condition: string): Promise<() => Promise<void>> {
      await ctx.pool.query(`
        create or replace function l41_test_fail() returns trigger language plpgsql as $$
        begin
          if ${condition} then raise exception 'injected failure (L4.1 test)'; end if;
          return new;
        end $$`);
      await ctx.pool.query(`create trigger l41_test_fail before update on approval_requests for each row execute function l41_test_fail()`);
      return async () => {
        await ctx.pool.query(`drop trigger l41_test_fail on approval_requests`);
        await ctx.pool.query('drop function l41_test_fail()');
      };
    }

    /** More approval requests, each waiting on its own execution started by the initiator. */
    async function moreWaitingApprovals(n: number): Promise<string[]> {
      const created: string[] = [];
      for (let i = 0; i < n; i++) {
        const exec = await startExecution(initiator, wf);
        await control.markRunning(exec);
        await control.markStepRunning(exec, 'log', 1);
        await control.recordStepResult({ executionId: exec, stepId: 'log', attempt: 1, outcome: 'succeeded', output: {} });
        const { approvalId: id } = await approvals.createApprovalRequest(requestInput({ executionId: exec }));
        await control.markWaitingForApproval(exec, 'deploy', id);
        created.push(id);
      }
      return created;
    }

    it('the response does not wait for Temporal: it returns while the signal is in flight, which then completes', async () => {
      let release: () => void = () => undefined;
      gateway.signalGate = new Promise<void>((resolve) => (release = resolve));
      // If the request awaited the signal, it would hang here until the test timed out.
      const res = await approve(approver);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'APPROVED', decidedBy: ids.approver });
      // Committed and claimed, but not marked delivered while Temporal has not answered.
      const { rows } = await ctx.pool.query(`select status, signal_delivered_at, signal_attempts from approval_requests where id = $1`, [approvalId]);
      expect(rows[0]).toMatchObject({ status: 'APPROVED', signal_delivered_at: null, signal_attempts: 1 });
      expect(gateway.signals).toHaveLength(0);
      // The deciding process owns this attempt: even an immediate scan leaves the claimed row alone.
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0 })).toEqual({ delivered: 0, notNeeded: 0, failed: 0 });

      release();
      expect(await sentSignals()).toEqual([expectedSignal()]);
      expect(await signalState(approvalId)).toMatchObject({ status: 'APPROVED', delivered: true, attempts: 1 });
    });

    it('the response stays prompt while Temporal is down; the committed decision waits for redelivery', async () => {
      gateway.failSignal = temporalDown();
      const started = Date.now();
      const res = await approve(approver);
      // Generous bound: guards against the request awaiting anything slow.
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(res.status).toBe(200);
      expect(await signalState(approvalId)).toMatchObject({ status: 'APPROVED', delivered: false, attempts: 1 });
      expect((await executionRow(ctx.pool, executionId)).status).toBe('WAITING_FOR_APPROVAL');
    });

    it('API process stops right after the commit (no attempt made): the Control Plane Worker delivers it later', async () => {
      // The post-commit claim fails, as if the process had died first: committed, never attempted.
      const restore = await failApprovalUpdatesWhen(`old.signal_last_attempt_at is null and new.signal_last_attempt_at is not null`);
      try {
        await approve(approver).then((r) => expect(r.status).toBe(200));
        expect(await signalState(approvalId)).toMatchObject({ status: 'APPROVED', delivered: false, attempts: 0 });
      } finally {
        await restore();
      }
      expect(await sentSignals()).toHaveLength(0);
      // Too recent for the default scan, then picked up once old enough.
      expect(await approvals.redeliverPendingDecisions()).toEqual({ delivered: 0, notNeeded: 0, failed: 0 });
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0 })).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
      expect(await sentSignals()).toEqual([expectedSignal()]);
      expect(await signalState(approvalId)).toMatchObject({ status: 'APPROVED', delivered: true, attempts: 1 });
    });

    it('a claimer that crashes before signalling delays the row until its backoff has passed, then it is delivered', async () => {
      gateway.failSignal = temporalDown();
      await approve(approver).then((r) => expect(r.status).toBe(200));
      await approvals.settleSignalDeliveries(); // the post-commit attempt ran while Temporal was down
      gateway.failSignal = null;
      // State left by a worker that claimed the row (attempt 2) and died before sending anything.
      await ctx.pool.query(`update approval_requests set signal_attempts = 2, signal_last_attempt_at = now() where id = $1`, [approvalId]);
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0 })).toEqual({ delivered: 0, notNeeded: 0, failed: 0 });
      // Backoff after two attempts is 10 s · 2 = 20 s.
      await ageLastAttempt(approvalId, 15_000);
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0 })).toEqual({ delivered: 0, notNeeded: 0, failed: 0 });
      await ageLastAttempt(approvalId, 21_000);
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0 })).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
      expect(await sentSignals()).toEqual([expectedSignal()]);
      expect(await signalState(approvalId)).toMatchObject({ delivered: true, attempts: 3 });
    });

    it('a crash after the signal but before the delivered marker causes one harmless duplicate signal', async () => {
      gateway.failSignal = temporalDown();
      await approve(approver).then((r) => expect(r.status).toBe(200));
      await approvals.settleSignalDeliveries(); // the post-commit attempt ran while Temporal was down
      gateway.failSignal = null;
      // The signal goes out, but the marker write fails (as if the process died between the two).
      const restore = await failApprovalUpdatesWhen(`new.signal_delivered_at is not null`);
      try {
        expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0, retryAfterMs: 0 })).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
      } finally {
        await restore();
      }
      expect(await signalState(approvalId)).toMatchObject({ status: 'APPROVED', delivered: false, attempts: 2 });
      expect(await sentSignals()).toEqual([expectedSignal()]);

      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0, retryAfterMs: 0 })).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
      // The duplicate is the identical committed decision; nothing else changed.
      expect(await sentSignals()).toEqual([expectedSignal(), expectedSignal()]);
      const firstDelivered = await deliveredAt(approvalId);
      expect(firstDelivered).not.toBeNull();
      expect(await signalState(approvalId)).toMatchObject({ status: 'APPROVED', decidedBy: ids.approver, delivered: true, attempts: 3 });
      expect((await auditActions(ctx.pool, approvalId)).filter((a) => a.action === 'approval.approved')).toHaveLength(1);
      // A delivered row is never claimed again, and its delivered timestamp is never overwritten.
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0, retryAfterMs: 0 })).toEqual({ delivered: 0, notNeeded: 0, failed: 0 });
      expect(await deliveredAt(approvalId)).toEqual(firstDelivered);
    });

    it('concurrent redelivery scans claim each pending decision exactly once', async () => {
      const others = await moreWaitingApprovals(4);
      gateway.failSignal = temporalDown();
      for (const id of [approvalId, ...others]) {
        await post(approver, `/approvals/${id}/approve`).send({}).expect(200);
      }
      await approvals.settleSignalDeliveries();
      gateway.failSignal = null;
      await ctx.pool.query(`update approval_requests set signal_last_attempt_at = now() - interval '1 hour' where status = 'APPROVED'`);

      const results = await Promise.all([0, 1, 2].map(() => approvals.redeliverPendingDecisions({ minAgeMs: 0 })));
      expect(results.reduce((n, r) => n + r.delivered, 0)).toBe(5);
      expect(results.every((r) => r.failed === 0 && r.notNeeded === 0)).toBe(true);
      const signalled = (await sentSignals()).map((s) => s.signal.approvalId).sort();
      expect(signalled).toEqual([approvalId, ...others].sort());
      expect(
        await countRows(
          `select count(*)::int as n from approval_requests where status = 'APPROVED' and signal_delivered_at is not null and signal_attempts = 2`,
        ),
      ).toBe(5);
    });

    it('a row locked by another claimer is skipped without waiting (FOR UPDATE SKIP LOCKED)', async () => {
      const [other] = await moreWaitingApprovals(1);
      gateway.failSignal = temporalDown();
      await approve(approver).then((r) => expect(r.status).toBe(200));
      await post(approver, `/approvals/${other}/approve`).send({}).expect(200);
      await approvals.settleSignalDeliveries();
      gateway.failSignal = null;

      const blocker = new Client({ connectionString: inject('databaseUrl') });
      await blocker.connect();
      try {
        await blocker.query('begin');
        await blocker.query(`select id from approval_requests where id = $1 for update`, [approvalId]);
        // Without SKIP LOCKED this would block on the lock until the test timed out.
        expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0, retryAfterMs: 0 })).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
        expect((await sentSignals()).map((s) => s.signal.approvalId)).toEqual([other]);
      } finally {
        await blocker.query('rollback');
        await blocker.end();
      }
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0, retryAfterMs: 0 })).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
      expect(await signalState(approvalId)).toMatchObject({ delivered: true, attempts: 2 });
    });

    it('failed attempts back off exponentially, capped at the maximum delay', async () => {
      gateway.failSignal = temporalDown();
      await approve(approver).then((r) => expect(r.status).toBe(200)); // attempt 1
      // After attempt n the row is due again after 10 s · 2^(n − 1).
      for (const [attempts, notYet, due] of [
        [1, 9_000, 10_500],
        [2, 19_000, 20_500],
        [3, 39_000, 40_500],
      ] as const) {
        expect(await signalState(approvalId)).toMatchObject({ attempts, delivered: false });
        await ageLastAttempt(approvalId, notYet);
        expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0 })).toEqual({ delivered: 0, notNeeded: 0, failed: 0 });
        await ageLastAttempt(approvalId, due);
        expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0 })).toEqual({ delivered: 0, notNeeded: 0, failed: 1 });
      }
      // Many attempts later the delay is capped at 5 minutes, so an outage never parks a decision for good.
      await ctx.pool.query(`update approval_requests set signal_attempts = 40 where id = $1`, [approvalId]);
      await ageLastAttempt(approvalId, 299_000);
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0 })).toEqual({ delivered: 0, notNeeded: 0, failed: 0 });
      await approvals.settleSignalDeliveries(); // the post-commit attempt ran while Temporal was down
      gateway.failSignal = null;
      await ageLastAttempt(approvalId, 300_500);
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0 })).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
      expect(await signalState(approvalId)).toMatchObject({ delivered: true, attempts: 41 });
    });

    it('a decision committed just before the timeout stays authoritative while its signal is undelivered', async () => {
      gateway.failSignal = temporalDown();
      await approve(approver).then((r) => expect(r.status).toBe(200));
      // The interpreter's timer fires before any signal arrived: the record, not the signal, decides.
      expect(await approvals.expireApproval(approvalId)).toEqual({ status: 'APPROVED' });
      await control.resumeAfterApproval(executionId, 'deploy');
      expect((await executionRow(ctx.pool, executionId)).status).toBe('RUNNING');
      // A late redelivery then finds nothing to signal and cannot change either state.
      await approvals.settleSignalDeliveries(); // the post-commit attempt ran while Temporal was down
      gateway.failSignal = null;
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0, retryAfterMs: 0 })).toEqual({ delivered: 0, notNeeded: 1, failed: 0 });
      expect(await sentSignals()).toHaveLength(0);
      expect(await signalState(approvalId)).toMatchObject({ status: 'APPROVED', decidedBy: ids.approver, delivered: true, attempts: 2 });
      expect((await executionRow(ctx.pool, executionId)).status).toBe('RUNNING');
      expect((await auditActions(ctx.pool, approvalId)).map((a) => a.action)).toEqual(['approval.requested', 'approval.approved']);
    });
  });
  describe('signal delivery observability and operator recovery (L4.3)', () => {
    // This file's app runs with APPROVAL_SIGNAL_STUCK_AFTER_SECONDS=120 and APPROVAL_SIGNAL_ATTENTION_ATTEMPTS=3.
    const overview = async (s: Session, qs = ''): Promise<SignalDeliveryOverviewDto> => {
      await approvals.settleSignalDeliveries();
      const res = await s.agent.get(`/api/v1/approvals/signal-deliveries${qs}`);
      expect(res.status).toBe(200);
      return res.body as SignalDeliveryOverviewDto;
    };
    const retry = (s: Session, id: string, body: object = {}) => post(s, `/approvals/${id}/signal-delivery/retry`).send(body);
    const workflowGone = () => AppError.conflict('EXECUTION_NOT_ACTIVE', 'The execution is not running in the orchestration engine.');
    const healthOf = async (s: Session): Promise<SystemHealthDto> => (await s.agent.get('/api/v1/system/health').expect(200)).body as SystemHealthDto;
    const signalDeliveryHealth = (h: SystemHealthDto) => h.components.find((c) => c.name === 'approval-signal-delivery');

    /** Time travel on the outbox columns (no sleeping). */
    async function setOutbox(id: string, fields: { decidedAgoMs?: number; attempts?: number; lastAttemptAgoMs?: number }): Promise<void> {
      if (fields.decidedAgoMs !== undefined) {
        await ctx.pool.query(`update approval_requests set decided_at = now() - $2 * interval '1 millisecond' where id = $1`, [id, fields.decidedAgoMs]);
      }
      if (fields.attempts !== undefined) {
        await ctx.pool.query(`update approval_requests set signal_attempts = $2 where id = $1`, [id, fields.attempts]);
      }
      if (fields.lastAttemptAgoMs !== undefined) {
        await ctx.pool.query(`update approval_requests set signal_last_attempt_at = now() - $2 * interval '1 millisecond' where id = $1`, [
          id,
          fields.lastAttemptAgoMs,
        ]);
      }
    }

    async function decisionRow(id: string): Promise<Record<string, unknown>> {
      const { rows } = await ctx.pool.query(
        `select status, decided_by, decided_at, reason, comment, signal_delivered_at, signal_attempts, signal_last_error from approval_requests where id = $1`,
        [id],
      );
      return rows[0] as Record<string, unknown>;
    }

    async function anotherWaitingApproval(): Promise<string> {
      const exec = await startExecution(initiator, wf);
      await control.markRunning(exec);
      await control.markStepRunning(exec, 'log', 1);
      await control.recordStepResult({ executionId: exec, stepId: 'log', attempt: 1, outcome: 'succeeded', output: {} });
      const { approvalId: id } = await approvals.createApprovalRequest(requestInput({ executionId: exec }));
      await control.markWaitingForApproval(exec, 'deploy', id);
      return id;
    }

    it('reports undelivered decisions with attempts, last attempt and last error, without approval payloads', async () => {
      gateway.failSignal = temporalDown();
      await post(approver, `/approvals/${approvalId}/approve`).send({ comment: 'ship it, token=abc' }).expect(200);

      const body = await overview(operator); // Operators (system:read) may inspect
      expect(body.summary).toMatchObject({
        pending: 1,
        attention: 0,
        stuck: 0,
        repeatedFailures: 0,
        workflowUnavailable: 0,
        maxAttempts: 1,
        thresholds: { stuckAfterSeconds: 120, attentionAttempts: 3 },
      });
      expect(body.summary.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(0);
      expect(body.summary.oldestPendingAgeSeconds).toBeLessThan(10);
      expect(body.total).toBe(1);
      const [item] = body.items;
      expect(item).toMatchObject({
        approvalId,
        executionId,
        workflowId: wf.workflowId,
        stepId: 'deploy',
        decision: 'APPROVED',
        attempts: 1,
        lastError: 'TEMPORAL_UNAVAILABLE',
        attention: [],
      });
      expect(item!.lastAttemptAt).not.toBeNull();
      expect(new Date(item!.nextAttemptAt).getTime() - new Date(item!.lastAttemptAt!).getTime()).toBe(10_000);
      // No step inputs, rejection reason or comment in the operational view.
      expect(Object.keys(item!).sort()).toEqual(
        ['approvalId', 'executionId', 'workflowId', 'workflowName', 'stepId', 'stepName', 'decision', 'decidedAt', 'ageSeconds', 'attempts', 'lastAttemptAt', 'nextAttemptAt', 'lastError', 'attention'].sort(),
      );
      expect(JSON.stringify(body)).not.toContain('token=abc');

      // Health: retrying normally is not a problem.
      expect(signalDeliveryHealth(await healthOf(operator))).toMatchObject({ status: 'up', detail: expect.stringContaining('retrying normally') });

      gateway.failSignal = null;
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0, retryAfterMs: 0 })).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
      const after = await overview(operator);
      expect(after.summary).toMatchObject({ pending: 0, attention: 0, oldestPendingAgeSeconds: null, maxAttempts: 0 });
      expect(after.items).toEqual([]);
      expect(signalDeliveryHealth(await healthOf(operator))).toMatchObject({ status: 'up', detail: 'All committed approval decisions delivered' });
    });

    it('oldest age and the configured stuck threshold: only decisions past it need attention', async () => {
      const other = await anotherWaitingApproval();
      gateway.failSignal = temporalDown();
      await post(approver, `/approvals/${approvalId}/approve`).send({}).expect(200);
      await post(approver, `/approvals/${other}/reject`).send({ reason: 'not today' }).expect(200);
      await approvals.settleSignalDeliveries();
      await setOutbox(approvalId, { decidedAgoMs: 150_000 }); // past the configured 120 s
      await setOutbox(other, { decidedAgoMs: 60_000 }); // still young

      const all = await overview(operator);
      expect(all.summary).toMatchObject({ pending: 2, attention: 1, stuck: 1, repeatedFailures: 0, workflowUnavailable: 0 });
      expect(all.summary.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(150);
      expect(all.summary.oldestPendingAgeSeconds).toBeLessThan(170);
      expect(all.items.map((i) => [i.approvalId, i.attention])).toEqual([
        [approvalId, ['stuck']],
        [other, []],
      ]);
      const attention = await overview(operator, '?attention=true');
      expect(attention.total).toBe(1);
      expect(attention.items.map((i) => i.approvalId)).toEqual([approvalId]);
      expect((await operator.agent.get('/api/v1/approvals/signal-deliveries?attention=maybe')).status).toBe(400);

      // Visible in health as its own component: the system is degraded, never reported dead.
      const health = await healthOf(operator);
      expect(signalDeliveryHealth(health)).toMatchObject({ status: 'down', detail: expect.stringContaining('1 approval decision(s) need operator attention (1 stuck)') });
      expect(health.status).not.toBe('unhealthy');
      expect(health.components.find((c) => c.name === 'database')).toMatchObject({ status: 'up' });
    });

    it('repeated failures need attention, yet automatic redelivery keeps going until it succeeds', async () => {
      gateway.failSignal = temporalDown();
      await post(approver, `/approvals/${approvalId}/approve`).send({}).expect(200); // attempt 1
      await approvals.settleSignalDeliveries();
      for (let i = 0; i < 2; i++) {
        expect(await approvals.redeliverPendingDecisions(NOW)).toEqual({ delivered: 0, notNeeded: 0, failed: 1 });
      }
      let body = await overview(operator);
      expect(body.items[0]).toMatchObject({ attempts: 3, attention: ['repeated_failures'], lastError: 'TEMPORAL_UNAVAILABLE' });
      expect(body.summary).toMatchObject({ attention: 1, repeatedFailures: 1, maxAttempts: 3 });

      // No cap: the threshold only raises visibility; scans keep claiming the row.
      for (let i = 0; i < 4; i++) {
        expect(await approvals.redeliverPendingDecisions(NOW)).toEqual({ delivered: 0, notNeeded: 0, failed: 1 });
      }
      expect(await decisionRow(approvalId)).toMatchObject({ status: 'APPROVED', signal_delivered_at: null, signal_attempts: 7 });

      gateway.failSignal = null;
      expect(await approvals.redeliverPendingDecisions(NOW)).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
      body = await overview(operator);
      expect(body.summary).toMatchObject({ pending: 0, attention: 0 });
      expect(await sentSignals()).toHaveLength(1);
      // An outage is not an audit event; only the decision itself is audited.
      expect((await auditActions(ctx.pool, approvalId)).map((a) => a.action)).toEqual(['approval.requested', 'approval.approved']);
    });

    it('a missing Temporal workflow is reported once, audited, never marked delivered and never restarted', async () => {
      gateway.failSignal = workflowGone();
      await post(approver, `/approvals/${approvalId}/approve`).send({}).expect(200);
      await approvals.settleSignalDeliveries();

      let body = await overview(operator);
      expect(body.items[0]).toMatchObject({ attempts: 1, lastError: 'WORKFLOW_UNAVAILABLE', attention: ['workflow_unavailable'] });
      expect(body.summary).toMatchObject({ pending: 1, attention: 1, workflowUnavailable: 1 });
      // Retried like any other failure, but audited only when the condition first appears.
      expect(await approvals.redeliverPendingDecisions(NOW)).toEqual({ delivered: 0, notNeeded: 0, failed: 1 });
      expect(await approvals.redeliverPendingDecisions(NOW)).toEqual({ delivered: 0, notNeeded: 0, failed: 1 });
      const undeliverable = (await auditActions(ctx.pool, approvalId)).filter((a) => a.action === 'approval.signal_undeliverable');
      expect(undeliverable).toHaveLength(1);
      expect(undeliverable[0]).toMatchObject({
        outcome: 'failure',
        severity: 'warning',
        metadata: { executionId, stepId: 'deploy', decision: 'APPROVED', attempt: 1, error: 'WORKFLOW_UNAVAILABLE' },
      });

      // An operator retry reports the condition honestly instead of claiming success.
      await setOutbox(approvalId, { lastAttemptAgoMs: 60_000 });
      const res = await retry(third, approvalId);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ result: 'failed', error: 'WORKFLOW_UNAVAILABLE', delivered: false, attempts: 4 });
      expect((res.body as SignalRetryResultDto).detail).toContain('no longer exists in the orchestration engine');
      expect(JSON.stringify(res.body)).not.toMatch(/execution-[0-9a-f-]{36}|7233|temporal/i);

      // The committed decision and the execution state are untouched; no new workflow was started.
      expect(await decisionRow(approvalId)).toMatchObject({ status: 'APPROVED', decided_by: ids.approver, signal_delivered_at: null, signal_last_error: 'WORKFLOW_UNAVAILABLE' });
      expect((await executionRow(ctx.pool, executionId)).status).toBe('WAITING_FOR_APPROVAL');
      expect(gateway.starts).toHaveLength(1); // only the original start
      expect(gateway.signals).toHaveLength(0);
      body = await overview(operator);
      expect(body.summary).toMatchObject({ pending: 1, workflowUnavailable: 1, repeatedFailures: 1 });
      expect(signalDeliveryHealth(await healthOf(operator))).toMatchObject({ status: 'down', detail: expect.stringContaining('workflow unavailable') });
    });

    it('only Owners can retry; Operators may only read; anonymous and CSRF-less requests are refused', async () => {
      gateway.failSignal = temporalDown();
      await post(approver, `/approvals/${approvalId}/approve`).send({}).expect(200);
      await approvals.settleSignalDeliveries();
      await setOutbox(approvalId, { lastAttemptAgoMs: 60_000 });

      expect((await retry(operator, approvalId)).status).toBe(403);
      const anon = request(ctx.app.getHttpServer());
      expect((await anon.get('/api/v1/approvals/signal-deliveries')).status).toBe(401);
      expect((await anon.post(`/api/v1/approvals/${approvalId}/signal-delivery/retry`).send({})).status).toBe(403); // CSRF first
      expect((await third.agent.post(`/api/v1/approvals/${approvalId}/signal-delivery/retry`).send({})).status).toBe(403); // no CSRF token
      expect((await retry(third, 'not-a-uuid')).status).toBe(404);
      expect((await retry(third, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
      // None of the refused requests claimed an attempt or signalled.
      expect(await decisionRow(approvalId)).toMatchObject({ signal_attempts: 1, signal_delivered_at: null });
      expect(gateway.signals).toHaveLength(0);
      expect((await auditActions(ctx.pool, approvalId)).some((a) => a.action.startsWith('approval.signal_retry'))).toBe(false);
    });

    it('recovers an already committed decision: one immediate attempt, audited, with the original decision', async () => {
      gateway.failSignal = temporalDown();
      await post(approver, `/approvals/${approvalId}/approve`).send({}).expect(200);
      await approvals.settleSignalDeliveries();
      gateway.failSignal = null;
      await setOutbox(approvalId, { lastAttemptAgoMs: 20_000 });

      const res = await retry(third, approvalId);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        approvalId,
        result: 'delivered',
        detail: 'The committed decision was delivered to its execution.',
        error: null,
        ineligibleReason: null,
        attempts: 2,
        delivered: true,
      });
      expect(await sentSignals()).toEqual([
        { executionId, signal: { approvalId, stepId: 'deploy', decision: 'APPROVED', decidedBy: ids.approver, reason: null } },
      ]);
      const audit = (await auditActions(ctx.pool, approvalId)).filter((a) => a.action.startsWith('approval.signal_retry'));
      expect(audit).toEqual([
        expect.objectContaining({ action: 'approval.signal_retry_requested', outcome: 'success', metadata: expect.objectContaining({ result: 'attempting', attempt: 2, previousError: 'TEMPORAL_UNAVAILABLE' }) }),
        expect.objectContaining({ action: 'approval.signal_retry_completed', outcome: 'success', metadata: expect.objectContaining({ result: 'delivered', attempt: 2, error: null }) }),
      ]);
      const { rows } = await ctx.pool.query(`select actor_id from audit_events where action like 'approval.signal_retry%' order by occurred_at, id`);
      expect(rows.map((r) => r.actor_id)).toEqual([ids.third, ids.third]);

      // Already delivered: not sent again, and the request is still audited.
      const again = await retry(third, approvalId);
      expect(again.body).toMatchObject({ result: 'not_eligible', ineligibleReason: 'ALREADY_DELIVERED', delivered: true, attempts: 2 });
      expect(await sentSignals()).toHaveLength(1);
      expect(await decisionRow(approvalId)).toMatchObject({ signal_attempts: 2 });
      expect((await auditActions(ctx.pool, approvalId)).filter((a) => a.action === 'approval.signal_retry_requested').at(-1)).toMatchObject({
        outcome: 'failure',
        metadata: expect.objectContaining({ result: 'not_eligible' }),
      });
    });

    it('recovery cannot change an APPROVED / REJECTED decision and refuses undecided requests', async () => {
      gateway.failSignal = temporalDown();
      await post(approver, `/approvals/${approvalId}/reject`).send({ reason: 'Wrong version' }).expect(200);
      await approvals.settleSignalDeliveries();
      gateway.failSignal = null;
      await setOutbox(approvalId, { lastAttemptAgoMs: 20_000 });
      const before = await decisionRow(approvalId);

      // Decision fields in the body are ignored: recovery only redelivers what is committed.
      const res = await retry(third, approvalId, { decision: 'APPROVED', reason: null, decidedBy: ids.third });
      expect(res.body).toMatchObject({ result: 'delivered' });
      expect(await sentSignals()).toEqual([
        { executionId, signal: { approvalId, stepId: 'deploy', decision: 'REJECTED', decidedBy: ids.approver, reason: 'Wrong version' } },
      ]);
      const after = await decisionRow(approvalId);
      for (const field of ['status', 'decided_by', 'decided_at', 'reason', 'comment'] as const) expect(after[field]).toEqual(before[field]);

      // PENDING, EXPIRED and CANCELLED requests have no decision to deliver.
      const pending = await anotherWaitingApproval();
      expect((await retry(third, pending)).body).toMatchObject({ result: 'not_eligible', ineligibleReason: 'NOT_DECIDED' });
      expect(await decisionRow(pending)).toMatchObject({ status: 'PENDING', signal_attempts: 0 });
      await approvals.expireApproval(pending);
      expect((await retry(third, pending)).body).toMatchObject({ result: 'not_eligible', ineligibleReason: 'NOT_DECIDED' });
      expect(await decisionRow(pending)).toMatchObject({ status: 'EXPIRED', signal_attempts: 0 });
      expect(await sentSignals()).toHaveLength(1);
    });

    it('concurrent recovery requests: exactly one attempt, the others report in_progress', async () => {
      gateway.failSignal = temporalDown();
      await post(approver, `/approvals/${approvalId}/approve`).send({}).expect(200);
      await approvals.settleSignalDeliveries();
      gateway.failSignal = null;
      await setOutbox(approvalId, { lastAttemptAgoMs: 60_000 });

      let release: () => void = () => undefined;
      gateway.signalGate = new Promise<void>((resolve) => (release = resolve));
      const first = retry(third, approvalId).then((r) => r);
      // Wait until the first request has claimed the row (attempt 2 committed) and is blocked in the signal.
      for (let i = 0; i < 200 && (await decisionRow(approvalId)).signal_attempts !== 2; i++) await new Promise((r) => setTimeout(r, 10));
      const others = await Promise.all([retry(third, approvalId), retry(approver, approvalId), retry(initiator, approvalId)]);
      expect(others.map((r) => r.body.result)).toEqual(['in_progress', 'in_progress', 'in_progress']);
      // A redelivery scan does not take the claimed row either.
      expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0 })).toEqual({ delivered: 0, notNeeded: 0, failed: 0 });
      release();
      expect((await first).body).toMatchObject({ result: 'delivered', attempts: 2 });
      expect(await sentSignals()).toHaveLength(1);
      expect(await decisionRow(approvalId)).toMatchObject({ signal_attempts: 2 });
      const audit = await auditActions(ctx.pool, approvalId);
      expect(audit.filter((a) => a.action === 'approval.signal_retry_requested')).toHaveLength(4);
      expect(audit.filter((a) => a.action === 'approval.signal_retry_completed')).toHaveLength(1);
    });

    it('simultaneous recovery requests on real PostgreSQL claim the row once (row lock, SKIP LOCKED)', async () => {
      gateway.failSignal = temporalDown();
      await post(approver, `/approvals/${approvalId}/approve`).send({}).expect(200);
      await approvals.settleSignalDeliveries();
      gateway.failSignal = null;
      await setOutbox(approvalId, { lastAttemptAgoMs: 60_000 });

      // A held row lock (e.g. a redelivery scan mid-claim) makes a retry answer at once instead of waiting.
      const blocker = new Client({ connectionString: inject('databaseUrl') });
      await blocker.connect();
      try {
        await blocker.query('begin');
        await blocker.query(`select id from approval_requests where id = $1 for update`, [approvalId]);
        expect((await retry(third, approvalId)).body).toMatchObject({ result: 'in_progress' });
      } finally {
        await blocker.query('rollback');
        await blocker.end();
      }

      // Five requests at once; the claimer's signal is held until the other four have answered, so all five
      // truly overlap (otherwise a late request could simply see the decision already delivered).
      let release: () => void = () => undefined;
      gateway.signalGate = new Promise<void>((resolve) => (release = resolve));
      let answered = 0;
      const running = Array.from({ length: 5 }, () => retry(third, approvalId).then((r) => (answered++, r)));
      for (let i = 0; i < 500 && answered < 4; i++) await new Promise((r) => setTimeout(r, 10));
      expect(answered).toBe(4);
      release();
      const results = await Promise.all(running);
      const counts = results.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.body.result]: (acc[r.body.result] ?? 0) + 1 }), {});
      expect(counts).toEqual({ delivered: 1, in_progress: 4 });
      expect(await sentSignals()).toHaveLength(1);
      expect(await decisionRow(approvalId)).toMatchObject({ signal_attempts: 2 });
    });

    it('signal delivery health is separate from liveness and from the Control Plane Worker check', async () => {
      gateway.failSignal = workflowGone();
      await post(approver, `/approvals/${approvalId}/approve`).send({}).expect(200);
      await approvals.settleSignalDeliveries();
      const checkedAt = new Date().toISOString();
      gateway.health = [
        { name: 'temporal', status: 'up', detail: 'Connected', latencyMs: 2, checkedAt },
        { name: 'control-plane-worker', status: 'down', detail: 'No Control Plane Worker is polling the task queue', latencyMs: 2, checkedAt },
      ];

      // Liveness stays OK: a delivery problem never reports the process as dead.
      expect((await request(ctx.app.getHttpServer()).get('/api/v1/health')).body).toEqual({ status: 'ok' });
      const health = await healthOf(operator);
      expect(health.status).toBe('degraded');
      const byName = Object.fromEntries(health.components.map((c) => [c.name, c.status]));
      expect(byName).toMatchObject({ database: 'up', temporal: 'up', 'control-plane-worker': 'down', 'approval-signal-delivery': 'down' });

      // The worker coming back does not hide the decision that still needs attention.
      gateway.health = null;
      expect(byNameStatus(await healthOf(operator))).toMatchObject({ 'control-plane-worker': 'up', 'approval-signal-delivery': 'down' });
    });

    function byNameStatus(h: SystemHealthDto): Record<string, string> {
      return Object.fromEntries(h.components.map((c) => [c.name, c.status]));
    }
  });
});
