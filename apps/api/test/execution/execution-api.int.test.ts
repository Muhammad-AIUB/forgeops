import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, type ExecutionDetailDto } from '@forgeops/contracts';
import { ExecutionControlService } from '../../src/modules/execution/execution-control.service';
import { TemporalGateway } from '../../src/modules/execution/temporal/temporal-gateway';
import { anonymous, createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';
import {
  addVersion,
  auditActions,
  CHECKSUM_STEP,
  createPublishedWorkflow,
  executionRow,
  FakeTemporalGateway,
  LOG_STEP,
  startExecution,
  stepStatuses,
  temporalDown,
  type WorkflowFixture,
} from './fixtures';

describe('Execution API', () => {
  let ctx: TestContext;
  const gateway = new FakeTemporalGateway();
  let owner: Session;
  let operator: Session;
  let ownerId: string;
  let operatorId: string;
  let wf: WorkflowFixture;
  let control: ExecutionControlService;

  beforeAll(async () => {
    ctx = await startTestApp({ APPROVAL_TIMEOUT_SECONDS: '3600' }, [{ provide: TemporalGateway, useValue: gateway }]);
    control = ctx.app.get(ExecutionControlService);
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    gateway.reset();
    await resetDatabase(ctx.pool);
    ownerId = (await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER', displayName: 'Olivia Owner' })).id;
    operatorId = (await createUser(ctx.pool, { email: 'op@example.test', role: 'OPERATOR', displayName: 'Oscar Operator' })).id;
    owner = await login(ctx.app, 'owner@example.test');
    operator = await login(ctx.app, 'op@example.test');
    wf = await createPublishedWorkflow(ctx.pool, ownerId);
  });

  const post = (s: Session, path: string) => s.agent.post(`/api/v1${path}`).set(CSRF_HEADER, s.csrf);

  describe('start', () => {
    it('starts a QUEUED execution pinned to the version with an immutable snapshot (202)', async () => {
      const res = await post(operator, `/workflows/${wf.workflowId}/executions`).send({ workflowVersionId: wf.versionId });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ executionId: expect.any(String), workflowVersionId: wf.versionId });
      const id = res.body.executionId as string;

      expect(gateway.starts).toHaveLength(1);
      const snap = gateway.starts[0]!;
      expect(snap).toMatchObject({
        executionId: id,
        workflowId: wf.workflowId,
        workflowVersionId: wf.versionId,
        versionNumber: 1,
        approvalTimeoutSeconds: 3600,
      });
      expect(snap.steps.map((s) => [s.id, s.approvalRequired])).toEqual([
        ['log', false],
        ['deploy', true],
      ]);

      const row = await executionRow(ctx.pool, id);
      expect(row.status).toBe('QUEUED');
      expect(row.triggered_by).toBe(operatorId);
      expect(row.temporal_workflow_id).toBe(`execution-${id}`);
      expect(await stepStatuses(ctx.pool, id)).toEqual({ log: 'PENDING', deploy: 'PENDING' });
      expect((await auditActions(ctx.pool, id)).map((a) => a.action)).toContain('execution.started');
    });

    it('applies a step-level approval addition (ADR-008)', async () => {
      const w = await createPublishedWorkflow(ctx.pool, ownerId, { steps: [CHECKSUM_STEP] });
      await startExecution(owner, w);
      expect(gateway.starts[0]!.steps[0]!.approvalRequired).toBe(true);
    });

    it('rejects draft, mismatched and unknown versions with 400 INVALID_WORKFLOW_VERSION', async () => {
      const draftId = await addVersion(ctx.pool, wf.workflowId, ownerId, 'DRAFT', [LOG_STEP], null);
      const other = await createPublishedWorkflow(ctx.pool, ownerId, { name: 'Other' });
      for (const versionId of [draftId, other.versionId, '00000000-0000-4000-8000-000000000000']) {
        const res = await post(owner, `/workflows/${wf.workflowId}/executions`).send({ workflowVersionId: versionId });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_WORKFLOW_VERSION');
      }
      expect(gateway.starts).toHaveLength(0);
      const { rows } = await ctx.pool.query('select count(*)::int as n from executions');
      expect(rows[0].n).toBe(0);
    });

    it('rejects an unknown workflow (404), an archived workflow (409) and invalid bodies/ids', async () => {
      const missing = await post(owner, `/workflows/00000000-0000-4000-8000-000000000000/executions`).send({ workflowVersionId: wf.versionId });
      expect(missing.status).toBe(404);
      const archived = await createPublishedWorkflow(ctx.pool, ownerId, { archived: true });
      const arch = await post(owner, `/workflows/${archived.workflowId}/executions`).send({ workflowVersionId: archived.versionId });
      expect(arch.status).toBe(409);
      expect(arch.body.code).toBe('WORKFLOW_ARCHIVED');
      await post(owner, `/workflows/not-a-uuid/executions`).send({ workflowVersionId: wf.versionId }).expect(404);
      const bad = await post(owner, `/workflows/${wf.workflowId}/executions`).send({ workflowVersionId: 'nope' });
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe('VALIDATION_FAILED');
      await post(owner, `/workflows/${wf.workflowId}/executions`).send({ workflowVersionId: wf.versionId, extra: 1 }).expect(400);
    });

    it('rejects a version that uses an unavailable activity (422)', async () => {
      const w = await createPublishedWorkflow(ctx.pool, ownerId, {
        steps: [{ id: 'url', name: 'Check', activityType: 'http.check-url', activityVersion: 1, inputs: { url: 'https://example.test' } }],
      });
      const res = await post(owner, `/workflows/${w.workflowId}/executions`).send({ workflowVersionId: w.versionId });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('ACTIVITY_UNAVAILABLE');
    });

    it('is idempotent per user + Idempotency-Key', async () => {
      const first = await startExecution(operator, wf, 'key-1');
      const again = await post(operator, `/workflows/${wf.workflowId}/executions`).set('Idempotency-Key', 'key-1').send({ workflowVersionId: wf.versionId });
      expect(again.status).toBe(202);
      expect(again.body.executionId).toBe(first);
      expect(gateway.starts).toHaveLength(1);

      // Another user may use the same key independently.
      const otherUser = await startExecution(owner, wf, 'key-1');
      expect(otherUser).not.toBe(first);

      // Same key, different request → 409.
      const v2 = await addVersion(ctx.pool, wf.workflowId, ownerId, 'PUBLISHED', [LOG_STEP], 2);
      const reused = await post(operator, `/workflows/${wf.workflowId}/executions`).set('Idempotency-Key', 'key-1').send({ workflowVersionId: v2 });
      expect(reused.status).toBe(409);
      expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');

      // Invalid keys.
      for (const key of ['k'.repeat(101), 'has space']) {
        const res = await post(operator, `/workflows/${wf.workflowId}/executions`).set('Idempotency-Key', key).send({ workflowVersionId: wf.versionId });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_IDEMPOTENCY_KEY');
      }
    });

    it('concurrent duplicate triggers with the same key create one execution', async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          post(operator, `/workflows/${wf.workflowId}/executions`).set('Idempotency-Key', 'race').send({ workflowVersionId: wf.versionId }),
        ),
      );
      expect(results.map((r) => r.status)).toEqual([202, 202, 202, 202, 202]);
      expect(new Set(results.map((r) => r.body.executionId)).size).toBe(1);
      const { rows } = await ctx.pool.query('select count(*)::int as n from executions');
      expect(rows[0].n).toBe(1);
    });

    it('marks the execution FAILED (INFRASTRUCTURE) and answers 503 when Temporal is unavailable', async () => {
      gateway.failStart = temporalDown();
      const res = await post(operator, `/workflows/${wf.workflowId}/executions`).set('Idempotency-Key', 'down-1').send({ workflowVersionId: wf.versionId });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('TEMPORAL_UNAVAILABLE');
      const { rows } = await ctx.pool.query('select * from executions');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'FAILED', failure_category: 'INFRASTRUCTURE', temporal_workflow_id: null });
      expect(rows[0].failure_reason).toMatch(/unavailable/i);
      expect(await stepStatuses(ctx.pool, rows[0].id)).toEqual({ log: 'SKIPPED', deploy: 'SKIPPED' });
      const audit = await auditActions(ctx.pool, rows[0].id);
      expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['execution.started', 'execution.failed']));

      // The replay of the same key answers the same 503 and does not start again.
      gateway.failStart = null;
      const replay = await post(operator, `/workflows/${wf.workflowId}/executions`).set('Idempotency-Key', 'down-1').send({ workflowVersionId: wf.versionId });
      expect(replay.status).toBe(503);
      expect(gateway.starts).toHaveLength(0);
    });

    it('answers 503 when the gateway is disabled, and also for an unexpected gateway error', async () => {
      gateway.enabled = false;
      await post(owner, `/workflows/${wf.workflowId}/executions`).send({ workflowVersionId: wf.versionId }).expect(503);
      gateway.enabled = true;
      gateway.failStart = new Error('connect ECONNREFUSED 10.1.2.3:7233');
      const res = await post(owner, `/workflows/${wf.workflowId}/executions`).send({ workflowVersionId: wf.versionId });
      expect(res.status).toBe(503);
      expect(JSON.stringify(res.body)).not.toContain('10.1.2.3');
      const { rows } = await ctx.pool.query(`select count(*)::int as n from executions where status = 'FAILED'`);
      expect(rows[0].n).toBe(2);
    });

    it('requires authentication and the CSRF token', async () => {
      const anon = await anonymous(ctx.app);
      const res = await anon.agent.post(`/api/v1/workflows/${wf.workflowId}/executions`).set(CSRF_HEADER, anon.csrf).send({ workflowVersionId: wf.versionId });
      expect(res.status).toBe(401);
      const noCsrf = await owner.agent.post(`/api/v1/workflows/${wf.workflowId}/executions`).send({ workflowVersionId: wf.versionId });
      expect(noCsrf.status).toBe(403);
      expect(noCsrf.body.code).toBe('CSRF_INVALID');
      expect(gateway.starts).toHaveLength(0);
    });
  });

  describe('read', () => {
    it('returns detail with steps and the initiator name, never Temporal ids', async () => {
      const id = await startExecution(operator, wf);
      const res = await owner.agent.get(`/api/v1/executions/${id}`);
      expect(res.status).toBe(200);
      const body = res.body as ExecutionDetailDto;
      expect(body).toMatchObject({
        id,
        status: 'QUEUED',
        triggeredBy: operatorId,
        triggeredByName: 'Oscar Operator',
        workflowName: 'Release pipeline',
        versionNumber: 1,
        stepCount: 2,
        completedStepCount: 0,
        pendingApprovalId: null,
        cancelRequestedBy: null,
      });
      expect(body.steps.map((s) => [s.stepId, s.index, s.status, s.approvalRequired])).toEqual([
        ['log', 0, 'PENDING', false],
        ['deploy', 1, 'PENDING', true],
      ]);
      expect(JSON.stringify(body)).not.toMatch(/temporal|execution-[0-9a-f]{8}-/i);
      expect(JSON.stringify(body)).not.toContain('idempotency');
    });

    it('404s for unknown and malformed ids', async () => {
      const unknown = await owner.agent.get('/api/v1/executions/00000000-0000-4000-8000-000000000000');
      expect(unknown.status).toBe(404);
      expect(unknown.body.code).toBe('EXECUTION_NOT_FOUND');
      await owner.agent.get('/api/v1/executions/abc').expect(404);
      await owner.agent.get('/api/v1/executions/abc/logs').expect(404);
      await request(ctx.app.getHttpServer()).get('/api/v1/executions').expect(401);
    });

    it('lists with filters, sorting and pagination', async () => {
      const other = await createPublishedWorkflow(ctx.pool, ownerId, { name: 'Other', projectId: '11111111-1111-4111-8111-111111111111' });
      const a = await startExecution(operator, wf);
      const b = await startExecution(owner, wf);
      const c = await startExecution(owner, other);
      await control.markRunning(a);
      await control.failExecution(a, { category: 'PERMANENT', reason: 'boom' });

      const all = await operator.agent.get('/api/v1/executions').expect(200);
      expect(all.body.total).toBe(3);
      expect(all.body.items.map((i: { id: string }) => i.id)).toEqual([c, b, a]);

      const asc = await operator.agent.get('/api/v1/executions?order=asc&pageSize=2&page=1').expect(200);
      expect(asc.body.items.map((i: { id: string }) => i.id)).toEqual([a, b]);
      expect(asc.body).toMatchObject({ page: 1, pageSize: 2, total: 3 });

      const failed = await operator.agent.get('/api/v1/executions?status=FAILED').expect(200);
      expect(failed.body.items.map((i: { id: string }) => i.id)).toEqual([a]);
      expect(failed.body.items[0]).toMatchObject({ failureCategory: 'PERMANENT', failureReason: 'boom' });
      expect(failed.body.items[0].durationMs).toBeGreaterThanOrEqual(0);

      const byWorkflow = await operator.agent.get(`/api/v1/executions?workflowId=${other.workflowId}`).expect(200);
      expect(byWorkflow.body.items.map((i: { id: string }) => i.id)).toEqual([c]);
      const byProject = await operator.agent.get('/api/v1/executions?projectId=11111111-1111-4111-8111-111111111111').expect(200);
      expect(byProject.body.total).toBe(1);
      const byUser = await operator.agent.get(`/api/v1/executions?triggeredBy=${operatorId}`).expect(200);
      expect(byUser.body.items.map((i: { id: string }) => i.id)).toEqual([a]);
      const byCompleted = await operator.agent.get('/api/v1/executions?sort=completedAt').expect(200);
      expect(byCompleted.body.items[0].id).toBe(a);

      await operator.agent.get('/api/v1/executions?status=NOPE').expect(400);
      await operator.agent.get('/api/v1/executions?pageSize=1000').expect(400);
    });

    it('pages logs with an afterId cursor', async () => {
      const id = await startExecution(owner, wf);
      for (let i = 1; i <= 5; i++) await control.appendLog(id, i % 2 ? 'log' : null, 'info', `line ${i}`);
      const first = await owner.agent.get(`/api/v1/executions/${id}/logs?limit=2`).expect(200);
      expect(first.body.items.map((l: { message: string }) => l.message)).toEqual(['line 1', 'line 2']);
      expect(first.body.items[0]).toMatchObject({ executionId: id, stepId: 'log', level: 'info' });
      const second = await owner.agent.get(`/api/v1/executions/${id}/logs?limit=10&afterId=${first.body.nextAfterId}`).expect(200);
      expect(second.body.items.map((l: { message: string }) => l.message)).toEqual(['line 3', 'line 4', 'line 5']);
      const empty = await owner.agent.get(`/api/v1/executions/${id}/logs?afterId=${second.body.nextAfterId}`).expect(200);
      expect(empty.body.items).toEqual([]);
      expect(empty.body.nextAfterId).toBe(second.body.nextAfterId);
      const bad = await owner.agent.get(`/api/v1/executions/${id}/logs?afterId=abc`);
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe('INVALID_CURSOR');
      await owner.agent.get(`/api/v1/executions/00000000-0000-4000-8000-000000000000/logs`).expect(404);
    });
  });

  describe('cancel', () => {
    it('cancels a QUEUED execution that never reached Temporal directly', async () => {
      // Simulate an execution whose Temporal start has not completed yet.
      const id = await startExecution(owner, wf);
      await ctx.pool.query('update executions set temporal_workflow_id = null where id = $1', [id]);
      const res = await post(owner, `/executions/${id}/cancel`).send();
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ id, status: 'CANCELLED', cancelRequestedBy: ownerId });
      expect(gateway.cancels).toEqual([]);
      expect(await stepStatuses(ctx.pool, id)).toEqual({ log: 'SKIPPED', deploy: 'SKIPPED' });
      const actions = (await auditActions(ctx.pool, id)).map((a) => a.action);
      expect(actions).toEqual(expect.arrayContaining(['execution.cancel_requested', 'execution.cancelled']));
    });

    it('a cancel that races the Temporal start still tells the interpreter to stop', async () => {
      gateway.onStart = async (snapshot) => {
        const r = await post(owner, `/executions/${snapshot.executionId}/cancel`).send();
        expect(r.body.status).toBe('CANCELLED');
      };
      const id = await startExecution(owner, wf);
      expect(gateway.cancels).toEqual([id]);
    });

    it('moves a RUNNING execution to CANCELLING, signals Temporal, and is idempotent', async () => {
      const id = await startExecution(operator, wf);
      await control.markRunning(id);
      const res = await post(owner, `/executions/${id}/cancel`).send();
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ status: 'CANCELLING', cancelRequestedBy: ownerId });
      expect(gateway.cancels).toEqual([id]);
      const again = await post(owner, `/executions/${id}/cancel`).send();
      expect(again.status).toBe(202);
      expect(again.body.status).toBe('CANCELLING');
      expect(gateway.cancels).toEqual([id]);
      expect((await auditActions(ctx.pool, id)).filter((a) => a.action === 'execution.cancel_requested')).toHaveLength(1);

      await control.markCancelled(id);
      expect((await executionRow(ctx.pool, id)).status).toBe('CANCELLED');
    });

    it('leaves the execution unchanged and answers 503 when Temporal cannot be told', async () => {
      const id = await startExecution(owner, wf);
      await control.markRunning(id);
      gateway.failCancel = new Error('unreachable');
      const res = await post(owner, `/executions/${id}/cancel`).send();
      expect(res.status).toBe(503);
      expect((await executionRow(ctx.pool, id)).status).toBe('RUNNING');
    });

    it('rejects cancelling a terminal execution with 409 EXECUTION_NOT_CANCELLABLE', async () => {
      const id = await startExecution(owner, wf);
      await control.markRunning(id);
      await control.completeExecution(id);
      const res = await post(owner, `/executions/${id}/cancel`).send();
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('EXECUTION_NOT_CANCELLABLE');
    });

    it('forbids Operators (403), requires CSRF, and 404s for unknown executions', async () => {
      const id = await startExecution(operator, wf);
      const res = await post(operator, `/executions/${id}/cancel`).send();
      expect(res.status).toBe(403);
      await owner.agent.post(`/api/v1/executions/${id}/cancel`).send().expect(403);
      await post(owner, `/executions/00000000-0000-4000-8000-000000000000/cancel`).send().expect(404);
      expect((await executionRow(ctx.pool, id)).status).toBe('QUEUED');
    });
  });
});
