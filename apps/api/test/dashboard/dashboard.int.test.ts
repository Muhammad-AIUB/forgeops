import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TemporalGateway } from '../../src/modules/execution/temporal/temporal-gateway';
import { ExecutionControlService } from '../../src/modules/execution/execution-control.service';
import { createPublishedWorkflow, FakeTemporalGateway, LOG_STEP, startExecution } from '../execution/fixtures';
import { createUser, login, resetDatabase, startTestApp, type TestContext } from '../support/test-app';

describe('Feature 03 — dashboard summary', () => {
  const gateway = new FakeTemporalGateway();
  let ctx: TestContext;
  let ownerId: string;

  beforeAll(async () => {
    ctx = await startTestApp({ WORKER_RUNTIME_URL: 'http://127.0.0.1:9' }, [{ provide: TemporalGateway, useValue: gateway }]);
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    gateway.reset();
    await resetDatabase(ctx.pool);
    ownerId = (await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER' })).id;
    await createUser(ctx.pool, { email: 'op@example.test', role: 'OPERATOR' });
  });

  it('requires authentication', async () => {
    await request(ctx.app.getHttpServer()).get('/api/v1/dashboard/summary').expect(401);
  });

  it('returns honest zeros on an empty system', async () => {
    const s = await login(ctx.app, 'op@example.test');
    const res = await s.agent.get('/api/v1/dashboard/summary').expect(200);
    expect(res.body.workflows).toEqual({ total: 0, active: 0, archived: 0 });
    expect(res.body.executions.total).toBe(0);
    expect(res.body.pendingApprovals).toBe(0);
    expect(res.body.recentExecutions).toEqual([]);
    expect(res.body.trend).toHaveLength(14);
    // Worker Runtime is unreachable in this test, so the summary must not claim "healthy".
    expect(res.body.health).not.toBe('healthy');
  });

  it('reflects real executions with consistent status definitions', async () => {
    const owner = await login(ctx.app, 'owner@example.test');
    const wf = await createPublishedWorkflow(ctx.pool, ownerId, { steps: [LOG_STEP] });
    await createPublishedWorkflow(ctx.pool, ownerId, { archived: true, name: 'Old' });
    const control = ctx.app.get(ExecutionControlService);

    const done = await startExecution(owner, wf);
    await control.markRunning(done);
    await control.markStepRunning(done, LOG_STEP.id, 1);
    await control.recordStepResult({ executionId: done, stepId: LOG_STEP.id, attempt: 1, outcome: 'succeeded', output: { logged: true, length: 5 } });
    await control.completeExecution(done);

    const failed = await startExecution(owner, wf);
    await control.markRunning(failed);
    await control.failExecution(failed, { category: 'PERMANENT', reason: 'boom' });

    const running = await startExecution(owner, wf);
    await control.markRunning(running);

    const res = await owner.agent.get('/api/v1/dashboard/summary').expect(200);
    expect(res.body.workflows).toEqual({ total: 2, active: 1, archived: 1 });
    expect(res.body.executions).toMatchObject({ total: 3, running: 1, succeeded: 1, failed: 1 });
    expect(res.body.executions.byStatus.COMPLETED).toBe(1);
    expect(res.body.recentExecutions).toHaveLength(3);
    expect(res.body.recentFailures.map((e: { id: string }) => e.id)).toEqual([failed]);
    const today = res.body.trend.at(-1);
    expect(today.completed + today.failed + today.other).toBe(3);
  });
});
