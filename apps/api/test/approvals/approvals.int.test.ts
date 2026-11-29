import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, type ApprovalDto } from '@forgeops/contracts';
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
      expect(gateway.signals).toEqual([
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
      expect(gateway.signals).toHaveLength(1);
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
      expect(gateway.signals[0]!.signal).toMatchObject({ decision: 'REJECTED', reason: 'Freeze window' });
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
      expect(gateway.signals).toHaveLength(0);
    });

    it('blocks Operators (403) and requires CSRF', async () => {
      const res = await post(operator, `/approvals/${approvalId}/approve`).send({});
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      await approver.agent.post(`/api/v1/approvals/${approvalId}/approve`).send({}).expect(403);
      await post(approver, `/approvals/00000000-0000-4000-8000-000000000000/approve`).send({}).expect(404);
      expect(gateway.signals).toHaveLength(0);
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
      expect(gateway.signals).toHaveLength(1);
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
      expect(gateway.signals).toHaveLength(0);
    });

    it('rolls the decision back when the execution is no longer waiting (409)', async () => {
      await control.failExecution(executionId, { category: 'INFRASTRUCTURE', reason: 'worker lost' });
      const res = await post(approver, `/approvals/${approvalId}/approve`).send({});
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('EXECUTION_NOT_WAITING_FOR_APPROVAL');
      const { rows } = await ctx.pool.query('select status from approval_requests where id = $1', [approvalId]);
      expect(rows[0].status).toBe('PENDING');
      const { rows: notes } = await ctx.pool.query(`select count(*)::int as n from notifications where kind = 'approval.approved'`);
      expect(notes[0].n).toBe(0);
    });

    it('rolls the decision back and answers 503 when Temporal cannot be signalled; a retry then succeeds', async () => {
      gateway.failSignal = temporalDown();
      const res = await post(approver, `/approvals/${approvalId}/approve`).send({});
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('TEMPORAL_UNAVAILABLE');
      const { rows } = await ctx.pool.query('select status from approval_requests where id = $1', [approvalId]);
      expect(rows[0].status).toBe('PENDING');
      expect((await auditActions(ctx.pool, approvalId)).filter((a) => a.action === 'approval.approved')).toHaveLength(0);

      gateway.failSignal = null;
      await post(approver, `/approvals/${approvalId}/approve`).send({}).expect(200);
      expect(gateway.signals).toHaveLength(1);
      // Execution state changes only when the interpreter resumes it.
      expect((await executionRow(ctx.pool, executionId)).status).toBe('WAITING_FOR_APPROVAL');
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
});
