import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, type DashboardSummaryDto, type MeDto } from '@forgeops/contracts';
import { ApprovalsService } from '../../src/modules/approvals/approvals.service';
import { ExecutionControlService } from '../../src/modules/execution/execution-control.service';
import { TemporalGateway } from '../../src/modules/execution/temporal/temporal-gateway';
import { createPublishedWorkflow, FakeTemporalGateway, LOG_STEP, startExecution } from '../execution/fixtures';
import { anonymous, createUser, createWorkspace, login, resetDatabase, startTestApp, TEST_PASSWORD, type Session, type TestContext } from '../support/test-app';

/**
 * ADR-027: a workspace is the isolation boundary. A signed-in user of workspace B who knows (or guesses) the id of a
 * resource of workspace A gets exactly what a missing id gets (404), never the resource and never a change to it.
 * Lists, counts and the audit log show only the caller's own workspace.
 */
describe('workspace isolation (ADR-027)', () => {
  let ctx: TestContext;
  const gateway = new FakeTemporalGateway();
  let control: ExecutionControlService;
  let approvals: ApprovalsService;
  let ownerA: Session;
  let ownerB: Session;
  let operatorB: Session;
  let a: { ownerId: string; operatorId: string; projectId: string; workflowId: string; versionId: string; executionId: string; approvalId: string; invitationId: string };

  beforeAll(async () => {
    ctx = await startTestApp({ APPROVAL_TIMEOUT_SECONDS: '3600' }, [{ provide: TemporalGateway, useValue: gateway }]);
    control = ctx.app.get(ExecutionControlService);
    approvals = ctx.app.get(ApprovalsService);
  });
  afterAll(async () => {
    await ctx.close();
  });

  const post = (s: Session, path: string) => s.agent.post(`/api/v1${path}`).set(CSRF_HEADER, s.csrf);

  beforeEach(async () => {
    await approvals.settleSignalDeliveries();
    gateway.reset();
    await resetDatabase(ctx.pool);
    // Workspace A: an Owner, an Operator and one of every workspace-scoped resource.
    const ownerId = (await createUser(ctx.pool, { email: 'owner-a@example.test', role: 'OWNER', displayName: 'Owner A' })).id;
    const operatorId = (await createUser(ctx.pool, { email: 'op-a@example.test', role: 'OPERATOR' })).id;
    ownerA = await login(ctx.app, 'owner-a@example.test');
    const project = await post(ownerA, '/projects').send({ name: 'Secret project', slug: 'secret' }).expect(201);
    const wf = await createPublishedWorkflow(ctx.pool, ownerId, { name: 'Secret pipeline' });
    const executionId = await startExecution(ownerA, wf);
    await control.markRunning(executionId);
    await control.markStepRunning(executionId, 'log', 1);
    await control.recordStepResult({ executionId, stepId: 'log', attempt: 1, outcome: 'succeeded', output: { logged: true, length: 5 } });
    const { approvalId } = await approvals.createApprovalRequest({
      executionId,
      workflowId: wf.workflowId,
      workflowName: 'Secret pipeline',
      versionNumber: 1,
      stepId: 'deploy',
      stepName: 'Deploy',
      activityType: 'release.simulated-deploy',
      risk: 'high',
      simulated: true,
      stepInputs: { environment: 'staging', version: 'v1.0.0' },
      requestedBy: ownerId,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await control.markWaitingForApproval(executionId, 'deploy', approvalId);
    const invitation = await post(ownerA, '/members/invitations').send({ email: 'invitee-a@example.test', role: 'OPERATOR' }).expect(201);
    a = {
      ownerId,
      operatorId,
      projectId: project.body.id,
      workflowId: wf.workflowId,
      versionId: wf.versionId,
      executionId,
      approvalId,
      invitationId: invitation.body.invitation.id,
    };

    // Workspace B: an Owner and an Operator of an unrelated workspace.
    const b = await createWorkspace(ctx.pool, { name: 'Workspace B' });
    await createUser(ctx.pool, { email: 'owner-b@example.test', role: 'OWNER', workspaceId: b });
    await createUser(ctx.pool, { email: 'op-b@example.test', role: 'OPERATOR', workspaceId: b });
    ownerB = await login(ctx.app, 'owner-b@example.test');
    operatorB = await login(ctx.app, 'op-b@example.test');
  });

  it('reports each user’s own workspace', () => {
    expect(ownerA.me.workspace.id).not.toBe(ownerB.me.workspace.id);
    expect(operatorB.me.workspace).toEqual(ownerB.me.workspace);
  });

  it('answers 404 to every read of another workspace’s resource', async () => {
    const reads = [
      `/projects/${a.projectId}`,
      `/workflows/${a.workflowId}`,
      `/workflows/${a.workflowId}/versions`,
      `/workflows/${a.workflowId}/versions/${a.versionId}`,
      `/executions/${a.executionId}`,
      `/executions/${a.executionId}/logs`,
      `/approvals/${a.approvalId}`,
    ];
    for (const s of [ownerB, operatorB]) {
      for (const path of reads) {
        const res = await s.agent.get(`/api/v1${path}`);
        expect(res.status, `${s.me.email} GET ${path}`).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain('Secret');
      }
    }
  });

  it('answers 404 to every change of another workspace’s resource and changes nothing', async () => {
    const auditBefore = (await ctx.pool.query(`select count(*)::int as n from audit_events where workspace_id = $1`, [ownerA.me.workspace.id])).rows[0].n;
    const writes: Array<[string, 'post' | 'patch' | 'put' | 'delete', Record<string, unknown>]> = [
      [`/projects/${a.projectId}`, 'patch', { name: 'Taken' }],
      [`/projects/${a.projectId}/archive`, 'post', {}],
      [`/workflows/${a.workflowId}`, 'patch', { name: 'Taken' }],
      [`/workflows/${a.workflowId}/archive`, 'post', {}],
      [`/workflows/${a.workflowId}/duplicate`, 'post', { name: 'Copy' }],
      [`/workflows/${a.workflowId}/draft`, 'put', { definition: { steps: [LOG_STEP] }, draftId: null, expectedRevision: null }],
      [`/workflows/${a.workflowId}/draft?draftId=${a.versionId}&expectedRevision=1`, 'delete', {}],
      [`/workflows/${a.workflowId}/draft/validate`, 'post', { definition: { steps: [LOG_STEP] } }],
      [`/workflows/${a.workflowId}/executions`, 'post', { workflowVersionId: a.versionId }],
      [`/executions/${a.executionId}/cancel`, 'post', {}],
      [`/executions/${a.executionId}/reconcile`, 'post', {}],
      [`/approvals/${a.approvalId}/approve`, 'post', {}],
      [`/approvals/${a.approvalId}/reject`, 'post', { reason: 'not yours' }],
      [`/approvals/${a.approvalId}/signal-delivery/retry`, 'post', {}],
      [`/members/${a.operatorId}`, 'patch', { role: 'OWNER' }],
      [`/members/${a.operatorId}/deactivate`, 'post', {}],
      [`/members/${a.ownerId}/deactivate`, 'post', {}],
      [`/members/invitations/${a.invitationId}/revoke`, 'post', {}],
    ];
    for (const [path, method, body] of writes) {
      const res = await ownerB.agent[method](`/api/v1${path}`).set(CSRF_HEADER, ownerB.csrf).send(body);
      expect(res.status, `${method.toUpperCase()} ${path}`).toBe(404);
    }

    // Workspace A is exactly as it was.
    expect((await ownerA.agent.get(`/api/v1/projects/${a.projectId}`).expect(200)).body).toMatchObject({ name: 'Secret project', archived: false });
    expect((await ownerA.agent.get(`/api/v1/workflows/${a.workflowId}`).expect(200)).body).toMatchObject({ name: 'Secret pipeline', archived: false });
    expect((await ownerA.agent.get(`/api/v1/executions/${a.executionId}`).expect(200)).body.status).toBe('WAITING_FOR_APPROVAL');
    expect((await ownerA.agent.get(`/api/v1/approvals/${a.approvalId}`).expect(200)).body.status).toBe('PENDING');
    const members = (await ownerA.agent.get('/api/v1/members').expect(200)).body.items as Array<{ id: string; role: string; active: boolean }>;
    expect(members.find((m) => m.id === a.operatorId)).toMatchObject({ role: 'OPERATOR', active: true });
    const invitations = (await ownerA.agent.get('/api/v1/members/invitations').expect(200)).body.items as Array<{ id: string; status: string }>;
    expect(invitations.find((i) => i.id === a.invitationId)?.status).toBe('PENDING');
    expect(gateway.starts).toHaveLength(1);
    expect(gateway.signals).toHaveLength(0);
    const auditAfter = (await ctx.pool.query(`select count(*)::int as n from audit_events where workspace_id = $1`, [ownerA.me.workspace.id])).rows[0].n;
    expect(auditAfter).toBe(auditBefore);
  });

  it('cannot attach another workspace’s project to a workflow', async () => {
    const res = await post(ownerB, '/workflows').send({ name: 'Mine', projectId: a.projectId });
    expect([400, 404]).toContain(res.status);
    expect((await ctx.pool.query(`select count(*)::int as n from workflows where project_id = $1`, [a.projectId])).rows[0].n).toBe(0);
  });

  it('lists, counts and audits only the caller’s workspace', async () => {
    for (const path of ['/projects', '/workflows', '/executions', '/approvals', '/members/invitations', '/audit-events', '/approvals/signal-deliveries']) {
      const res = await ownerB.agent.get(`/api/v1${path}`).expect(200);
      expect(JSON.stringify(res.body), path).not.toMatch(/Secret|owner-a@|invitee-a@/);
    }
    const members = (await ownerB.agent.get('/api/v1/members').expect(200)).body.items as Array<{ email: string }>;
    expect(members.map((m) => m.email).sort()).toEqual(['op-b@example.test', 'owner-b@example.test']);

    const summary = (await ownerB.agent.get('/api/v1/dashboard/summary').expect(200)).body as DashboardSummaryDto;
    expect(summary.workflows.total).toBe(0);
    expect(summary.executions.total).toBe(0);
    expect(summary.pendingApprovals).toBe(0);
    expect(summary.recentExecutions).toEqual([]);

    const own = (await ownerA.agent.get('/api/v1/dashboard/summary').expect(200)).body as DashboardSummaryDto;
    expect(own.workflows.total).toBe(1);
    expect(own.executions.total).toBe(1);
    expect(own.pendingApprovals).toBe(1);
  });

  it('allows the same project slug in two workspaces', async () => {
    await post(ownerB, '/projects').send({ name: 'Also secret', slug: 'secret' }).expect(201);
    const dup = await post(ownerA, '/projects').send({ name: 'Again', slug: 'secret' });
    expect(dup.status).toBe(409);
  });

  it('an invitation adds the new member to the inviting Owner’s workspace only', async () => {
    const created = await post(ownerB, '/members/invitations').send({ email: 'joiner@example.test', role: 'OPERATOR' }).expect(201);
    // An open invitation to the same email in another workspace is not superseded by it.
    const other = await post(ownerA, '/members/invitations').send({ email: 'joiner@example.test', role: 'OWNER' }).expect(201);
    const { agent, csrf } = await anonymous(ctx.app);
    await agent
      .post('/api/v1/auth/invitations/accept')
      .set(CSRF_HEADER, csrf)
      .send({ token: created.body.token, displayName: 'Joiner', password: TEST_PASSWORD })
      .expect(201);
    const joiner = await login(ctx.app, 'joiner@example.test');
    expect(joiner.me).toMatchObject({ role: 'OPERATOR', workspace: ownerB.me.workspace } satisfies Partial<MeDto>);
    const membersB = (await ownerB.agent.get('/api/v1/members').expect(200)).body.items as Array<{ email: string }>;
    expect(membersB.map((m) => m.email)).toContain('joiner@example.test');
    const membersA = (await ownerA.agent.get('/api/v1/members').expect(200)).body.items as Array<{ email: string }>;
    expect(membersA.map((m) => m.email)).not.toContain('joiner@example.test');
    // One account per email: the other workspace's invitation can no longer be accepted.
    const second = await agent
      .post('/api/v1/auth/invitations/accept')
      .set(CSRF_HEADER, csrf)
      .send({ token: other.body.token, displayName: 'Joiner', password: TEST_PASSWORD });
    expect(second.status).toBeGreaterThanOrEqual(400);
    expect(membersA.map((m) => m.email)).not.toContain('joiner@example.test');
  });
});
