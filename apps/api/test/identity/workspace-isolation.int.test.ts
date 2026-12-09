import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, type DashboardSummaryDto, type MeDto, type SystemHealthDto } from '@forgeops/contracts';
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

  /**
   * The Control Plane Worker has no session: activities, the approval timeout and the periodic sweeps name only an
   * execution or approval id. The workspace must therefore come from the stored row every time, never from a caller.
   */
  it('keeps background processing (activities, timeouts, sweeps) inside the execution’s own workspace', async () => {
    const workspaceA = ownerA.me.workspace.id;
    const workspaceB = ownerB.me.workspace.id;
    // A second Owner in each workspace: the initiator is never asked to decide, so someone else must be notified.
    const owner2A = (await createUser(ctx.pool, { email: 'owner2-a@example.test', role: 'OWNER' })).id;
    const owner2B = (await createUser(ctx.pool, { email: 'owner2-b@example.test', role: 'OWNER', workspaceId: workspaceB })).id;

    /** Drives a new execution to WAITING_FOR_APPROVAL exactly as the Control Plane activities do. */
    const waiting = async (session: Session, name: string): Promise<{ executionId: string; approvalId: string }> => {
      const wf = await createPublishedWorkflow(ctx.pool, session.me.id, { name });
      const executionId = await startExecution(session, wf);
      await control.markRunning(executionId);
      await control.markStepRunning(executionId, 'log', 1);
      await control.recordStepResult({ executionId, stepId: 'log', attempt: 1, outcome: 'succeeded', output: { logged: true, length: 5 } });
      await control.appendLog(executionId, 'log', 'warn', 'Try 1 failed; retrying');
      const { approvalId } = await approvals.createApprovalRequest({
        executionId,
        workflowId: wf.workflowId,
        workflowName: name,
        versionNumber: 1,
        stepId: 'deploy',
        stepName: 'Deploy',
        activityType: 'release.simulated-deploy',
        risk: 'high',
        simulated: true,
        stepInputs: { environment: 'staging', version: 'v1.0.0' },
        requestedBy: session.me.id,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      // A retried activity must find the same request, not create one elsewhere.
      await control.markWaitingForApproval(executionId, 'deploy', approvalId);
      return { executionId, approvalId };
    };
    const inA = await waiting(ownerA, 'Secret pipeline 2');
    const inB = await waiting(ownerB, 'B pipeline');

    // Workspace A's execution times out and is swept; nothing here names a workspace.
    expect(await approvals.expireApproval(inA.approvalId)).toEqual({ status: 'EXPIRED' });
    await control.markTimedOut(inA.executionId, { reason: 'The approval timed out.', stepId: 'deploy' });
    await approvals.cancelPendingForTerminalExecutions();
    await approvals.redeliverPendingDecisions({ minAgeMs: 0, retryAfterMs: 0 });
    // The first execution of workspace A (from beforeEach) is cancelled; the interpreter's cleanup then reports it.
    await post(ownerA, `/executions/${a.executionId}/cancel`).expect(202);
    await control.markCancelled(a.executionId);

    // Workspace B's execution and approval are untouched.
    expect((await ownerB.agent.get(`/api/v1/executions/${inB.executionId}`).expect(200)).body.status).toBe('WAITING_FOR_APPROVAL');
    expect((await ownerB.agent.get(`/api/v1/approvals/${inB.approvalId}`).expect(200)).body.status).toBe('PENDING');

    const n = async (sql: string, params: unknown[] = []): Promise<number> => (await ctx.pool.query<{ n: number }>(sql, params)).rows[0]!.n;
    // Every row written in the background carries the workspace of its execution.
    expect(await n(`select count(*)::int as n from approval_requests ar join executions e on e.id = ar.execution_id where ar.workspace_id <> e.workspace_id`)).toBe(0);
    expect(
      await n(
        `select count(*)::int as n from audit_events ev join executions e on e.id::text = ev.target_id
         where ev.target_type = 'execution' and ev.workspace_id is distinct from e.workspace_id`,
      ),
    ).toBe(0);
    expect(
      await n(
        `select count(*)::int as n from audit_events ev join approval_requests ar on ar.id::text = ev.target_id
         where ev.target_type = 'approval' and ev.workspace_id is distinct from ar.workspace_id`,
      ),
    ).toBe(0);
    expect(await n(`select count(*)::int as n from audit_events where workspace_id = $1 and action in ('execution.timed_out', 'approval.expired')`, [workspaceA])).toBe(2);
    expect(await n(`select count(*)::int as n from audit_events where workspace_id = $1 and action in ('execution.timed_out', 'approval.expired', 'approval.cancelled')`, [workspaceB])).toBe(0);

    // Notifications go only to members of the workspace that owns the execution or approval they link to.
    expect(
      await n(
        `select count(*)::int as n from notifications nt join users u on u.id = nt.recipient_id
         left join approval_requests ar on nt.link = '/approvals/' || ar.id
         left join executions e on nt.link = '/executions/' || e.id
         where coalesce(ar.workspace_id, e.workspace_id) is distinct from u.workspace_id`,
      ),
    ).toBe(0);
    const recipients = async (link: string): Promise<string[]> =>
      (await ctx.pool.query<{ recipient_id: string }>(`select recipient_id from notifications where link = $1 order by 1`, [link])).rows.map((r) => r.recipient_id);
    expect(await recipients(`/approvals/${inA.approvalId}`)).toEqual([owner2A]);
    expect(await recipients(`/approvals/${inB.approvalId}`)).toEqual([owner2B]);
    expect(await recipients(`/executions/${inA.executionId}`)).toEqual([a.ownerId]);

    // Neither side sees the other's background events.
    const auditB = JSON.stringify((await ownerB.agent.get('/api/v1/audit-events?pageSize=100').expect(200)).body);
    expect(auditB).not.toContain(inA.executionId);
    expect(auditB).not.toContain(inA.approvalId);
    const auditA = JSON.stringify((await ownerA.agent.get('/api/v1/audit-events?pageSize=100').expect(200)).body);
    expect(auditA).toContain(inA.executionId);
    expect(auditA).not.toContain(inB.executionId);
    expect(auditA).not.toContain(inB.approvalId);
  });

  it('does not show another workspace’s undelivered approval decisions in system health', async () => {
    // Workspace A has a decision that was committed two days ago and never delivered: it needs attention.
    await ctx.pool.query(
      `update approval_requests set status = 'APPROVED', decided_by = $2, decided_at = now() - interval '2 days' where id = $1`,
      [a.approvalId, a.operatorId],
    );
    const signalDelivery = async (s: Session) => {
      const body = (await s.agent.get('/api/v1/system/health').expect(200)).body as SystemHealthDto;
      return body.components.find((c) => c.name === 'approval-signal-delivery');
    };
    expect(await signalDelivery(ownerA)).toMatchObject({ status: 'down' });
    for (const session of [ownerB, operatorB]) {
      expect(await signalDelivery(session)).toMatchObject({ status: 'up', detail: 'All committed approval decisions delivered' });
    }
    // The platform-wide summary still counts it, for the Control Plane Worker.
    expect(await approvals.getSignalDeliverySummary()).toMatchObject({ pending: 1, attention: 1 });
    expect(await approvals.getSignalDeliverySummary(new Date(), ownerB.me.workspace.id)).toMatchObject({ pending: 0, attention: 0 });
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
