import type { Server } from 'node:http';
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import { ApprovalsService } from '../../src/modules/approvals/approvals.service';
import { ExecutionControlService } from '../../src/modules/execution/execution-control.service';
import { TemporalClientGateway } from '../../src/modules/execution/temporal/temporal-client.gateway';
import { TemporalGateway } from '../../src/modules/execution/temporal/temporal-gateway';
import { createVercelHandler, type VercelHandler } from '../../src/vercel';
import { auditActions, createPublishedWorkflow, FakeTemporalGateway, startExecution, temporalDown, type WorkflowFixture } from '../execution/fixtures';
import { createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';
import { fakeRuntime, functionEnv, serve, signInThrough } from './support';

/**
 * Approval signal delivery behind the Vercel entry point.
 *
 * The question these tests answer: can the Vercel runtime (a frozen instance, a killed instance, `waitUntil`
 * giving up, Temporal down or hanging, the same request arriving twice) ever lose or double-apply a committed
 * approval decision? The answer must be "no", because the PostgreSQL outbox on `approval_requests` is the source
 * of truth and `waitUntil` is only a best-effort extension of the instance's life (apps/api/src/vercel.ts).
 *
 * Setup: a second, in-process Nest app with a fake Temporal gateway stands in for the Control Plane Worker
 * (its `redeliverPendingDecisions` is exactly what the worker's 15 s tick calls) and seeds the fixtures. The
 * function handlers under test use the real `TemporalClientGateway`; where a scenario needs a controllable
 * Temporal, its `signalApprovalDecision` is replaced on the prototype, and two scenarios use a real network
 * failure (nothing listening, and a server that accepts TCP and never answers) instead.
 */

const handlers: VercelHandler[] = [];
const netServers: NetServer[] = [];
const openSockets = new Set<Socket>();

function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return functionEnv({ TEMPORAL_ENABLED: 'true', TEMPORAL_ADDRESS: '127.0.0.1:1', ...overrides });
}

/** One function instance (own Nest app, own pool) behind its own HTTP server. */
function instance(overrides: Record<string, string> = {}, options: { settleBudgetMs?: number } = {}) {
  const { runtime, waited } = fakeRuntime();
  const handler = createVercelHandler(runtime, env(overrides), options);
  handlers.push(handler);
  return { handler, server: serve(handler), waited };
}

interface Client {
  approve(approvalId: string): request.Test;
}

async function signIn(server: Server, email: string): Promise<Client> {
  const session = await signInThrough(server, email);
  return { approve: (approvalId) => session.post(`/approvals/${approvalId}/approve`).send({}) };
}

/** A TCP server that accepts connections and never says anything: a Temporal endpoint that hangs. */
async function hangingServer(): Promise<{ address: string; sockets: Set<Socket> }> {
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    openSockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
      openSockets.delete(socket);
    });
    socket.on('error', () => undefined);
  });
  netServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { address: `127.0.0.1:${port}`, sockets };
}

describe('Approval signal delivery behind the Vercel entry point', () => {
  let seed: TestContext; // stands in for the Control Plane Worker; seeds fixtures
  const gateway = new FakeTemporalGateway();
  let approvals: ApprovalsService; // the worker's view: runs the redelivery scan
  let control: ExecutionControlService;
  let admin: Pool;
  let initiator: Session;
  let wf: WorkflowFixture;
  let initiatorId: string;
  let approverId: string;

  /** Everything the (fake) Temporal received from function instances. */
  const sent: Array<{ executionId: string; approvalId: string; decision: string }> = [];
  let signalImpl: (() => Promise<void>) | undefined;

  async function waitingApproval(): Promise<string> {
    const executionId = await startExecution(initiator, wf);
    await control.markRunning(executionId);
    await control.markStepRunning(executionId, 'log', 1);
    await control.recordStepResult({ executionId, stepId: 'log', attempt: 1, outcome: 'succeeded', output: { logged: true, length: 5 } });
    const { approvalId } = await approvals.createApprovalRequest({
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
      requestedBy: initiatorId,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await control.markWaitingForApproval(executionId, 'deploy', approvalId);
    return approvalId;
  }

  async function outbox(approvalId: string): Promise<{ status: string; delivered: boolean; attempts: number; lastError: string | null }> {
    const { rows } = await admin.query(
      `select status, signal_delivered_at is not null as delivered, signal_attempts as attempts, signal_last_error as last_error from approval_requests where id = $1`,
      [approvalId],
    );
    return { status: rows[0].status, delivered: rows[0].delivered, attempts: rows[0].attempts, lastError: rows[0].last_error };
  }

  /** A BEFORE UPDATE trigger on approval_requests that raises when `condition` holds (injected failure). */
  async function failApprovalUpdatesWhen(condition: string): Promise<() => Promise<void>> {
    await admin.query(`
      create or replace function vercel_test_fail() returns trigger language plpgsql as $$
      begin
        if ${condition} then raise exception 'injected failure (vercel test)'; end if;
        return new;
      end $$`);
    await admin.query(`create trigger vercel_test_fail before update on approval_requests for each row execute function vercel_test_fail()`);
    return async () => {
      await admin.query(`drop trigger vercel_test_fail on approval_requests`);
      await admin.query('drop function vercel_test_fail()');
    };
  }

  /** What the Control Plane Worker's tick does: redeliver every undelivered decision that is due. */
  const workerTick = () => approvals.redeliverPendingDecisions({ minAgeMs: 0, retryAfterMs: 0 });

  beforeAll(async () => {
    seed = await startTestApp({}, [{ provide: TemporalGateway, useValue: gateway }]);
    approvals = seed.app.get(ApprovalsService);
    control = seed.app.get(ExecutionControlService);
    admin = new Pool({ connectionString: inject('databaseUrl'), max: 2 });
  });

  afterAll(async () => {
    await admin.end();
    await seed.close();
  });

  beforeEach(async () => {
    await approvals.settleSignalDeliveries();
    gateway.reset();
    sent.length = 0;
    signalImpl = undefined;
    await resetDatabase(admin);
    initiatorId = (await createUser(admin, { email: 'ann@example.test', role: 'OWNER', displayName: 'Ann Owner' })).id;
    approverId = (await createUser(admin, { email: 'bob@example.test', role: 'OWNER', displayName: 'Bob Owner' })).id;
    initiator = await login(seed.app, 'ann@example.test');
    wf = await createPublishedWorkflow(admin, initiatorId);
    // Function instances use the real gateway class; its signal method is the only thing replaced, so the rest of
    // the module graph (Execution's checks, the outbox) is the production code.
    vi.spyOn(TemporalClientGateway.prototype, 'signalApprovalDecision').mockImplementation(async (executionId, signal) => {
      if (signalImpl) await signalImpl();
      sent.push({ executionId, approvalId: signal.approvalId, decision: signal.decision });
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const handler of handlers.splice(0)) await handler.close();
    for (const socket of openSockets) socket.destroy(); // a server only closes once its connections are gone
    for (const server of netServers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('happy path: the decision commits, the response returns, waitUntil settles after the signal and the outbox is confirmed', async () => {
    const approvalId = await waitingApproval();
    const { server, waited } = instance();
    const bob = await signIn(server, 'bob@example.test');
    waited.length = 0; // forget the sign-in requests; only the approval request is of interest

    const res = await bob.approve(approvalId);
    expect(res.status).toBe(200);
    expect(waited).toHaveLength(1); // exactly one waitUntil per request, registered before Express handles it
    await Promise.all(waited);
    expect(sent).toEqual([{ executionId: expect.any(String), approvalId, decision: 'APPROVED' }]);
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: true, attempts: 1, lastError: null });
  });

  it('Temporal unreachable (nothing listening): the decision is final, the response is prompt, the worker delivers it later', async () => {
    vi.mocked(TemporalClientGateway.prototype.signalApprovalDecision).mockRestore(); // use the real gateway and a real refused connection
    const approvalId = await waitingApproval();
    const { server, waited } = instance({ TEMPORAL_ADDRESS: '127.0.0.1:1' });
    const bob = await signIn(server, 'bob@example.test');

    const started = Date.now();
    const res = await bob.approve(approvalId);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'APPROVED', decidedBy: approverId });
    expect(Date.now() - started).toBeLessThan(3_000); // the HTTP response never waits for Temporal

    await Promise.all(waited); // the instance is held until the (failed) attempt has been recorded, then released
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: false, attempts: 1, lastError: 'TEMPORAL_UNAVAILABLE' });

    // Temporal comes back, the worker's tick picks the row up from PostgreSQL alone: the function is long gone.
    expect(await workerTick()).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
    expect(gateway.signals).toHaveLength(1);
    expect(gateway.signals[0]?.signal).toMatchObject({ approvalId, decision: 'APPROVED', decidedBy: approverId });
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: true, attempts: 2 }); // lastError keeps the history of the failed attempt
    expect((await auditActions(admin, approvalId)).filter((a) => a.action === 'approval.approved')).toHaveLength(1);
  }, 60_000);

  it('Temporal hangs (accepts TCP, never answers): the response is prompt, waitUntil gives up at its budget, the outbox still delivers', async () => {
    vi.mocked(TemporalClientGateway.prototype.signalApprovalDecision).mockRestore();
    const approvalId = await waitingApproval();
    const hang = await hangingServer();
    const BUDGET_MS = 1_500;
    const { server, waited, handler } = instance({ TEMPORAL_ADDRESS: hang.address }, { settleBudgetMs: BUDGET_MS });
    const bob = await signIn(server, 'bob@example.test');
    waited.length = 0;

    const started = Date.now();
    const res = await bob.approve(approvalId);
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(BUDGET_MS); // not delayed by the hanging Temporal

    // The `waitUntil` promise is bounded: it settles at about the budget although the attempt is still running.
    const waitStarted = Date.now();
    await Promise.all(waited);
    const heldFor = Date.now() - waitStarted;
    expect(heldFor).toBeLessThan(BUDGET_MS + 1_500);
    // At that point the attempt is claimed (counted) but not finished, and nothing is marked delivered.
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: false, attempts: 1 });

    // The instance is then torn down (shutdown waits a bounded time for in-flight attempts, then closes the pool).
    await handler.close();
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: false });
    expect(await workerTick()).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: true });
    expect(gateway.signals).toHaveLength(1);
  }, 60_000);

  it('function frozen or killed while the signal is in flight: the claimed row is redelivered by the worker after its backoff', async () => {
    const approvalId = await waitingApproval();
    signalImpl = () => new Promise<void>(() => undefined); // the signal never completes: the instance is frozen / killed
    const { server, waited, handler } = instance({}, { settleBudgetMs: 500 });
    const bob = await signIn(server, 'bob@example.test');
    waited.length = 0;

    const res = await bob.approve(approvalId);
    expect(res.status).toBe(200);
    await Promise.all(waited);
    expect(sent).toHaveLength(0);
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: false, attempts: 1 });

    // A worker scan right now leaves the claimed row alone (its owner may still be running)...
    expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0 })).toEqual({ delivered: 0, notNeeded: 0, failed: 0 });
    // ...the instance goes away (the in-flight attempt is abandoned; shutdown waits a bounded time)...
    await handler.close();
    expect(await outbox(approvalId)).toMatchObject({ delivered: false, attempts: 1 });
    // ...and once the claim is older than the backoff, the worker delivers exactly one signal.
    await admin.query(`update approval_requests set signal_last_attempt_at = now() - interval '60 seconds' where id = $1`, [approvalId]);
    expect(await approvals.redeliverPendingDecisions({ minAgeMs: 0 })).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
    expect(gateway.signals).toHaveLength(1);
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: true, attempts: 2 });
  }, 60_000);

  it('function killed right after the commit (no attempt ever claimed): the decision is not lost and the worker delivers it', async () => {
    const approvalId = await waitingApproval();
    const { server, waited } = instance();
    const bob = await signIn(server, 'bob@example.test');
    waited.length = 0;

    // The post-commit claim cannot run, exactly as if the instance had died between the commit and the claim.
    const restore = await failApprovalUpdatesWhen(`old.signal_last_attempt_at is null and new.signal_last_attempt_at is not null`);
    try {
      const res = await bob.approve(approvalId);
      expect(res.status).toBe(200);
      await Promise.all(waited);
    } finally {
      await restore();
    }
    expect(sent).toHaveLength(0);
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: false, attempts: 0 });
    expect(await workerTick()).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
    expect(gateway.signals).toHaveLength(1);
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: true, attempts: 1 });
  });

  it('Temporal down (error from the client): the decision stays committed with a stable error code and is retried until it succeeds', async () => {
    const approvalId = await waitingApproval();
    signalImpl = () => Promise.reject(temporalDown());
    const { server, waited } = instance();
    const bob = await signIn(server, 'bob@example.test');
    waited.length = 0;

    expect((await bob.approve(approvalId)).status).toBe(200);
    await Promise.all(waited);
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: false, attempts: 1, lastError: 'TEMPORAL_UNAVAILABLE' });

    // Still down at the worker: a failed attempt is recorded, never marked delivered, and retried later.
    gateway.failSignal = temporalDown();
    expect(await workerTick()).toEqual({ delivered: 0, notNeeded: 0, failed: 1 });
    expect(await outbox(approvalId)).toMatchObject({ delivered: false, attempts: 2 });
    gateway.failSignal = null;
    await admin.query(`update approval_requests set signal_last_attempt_at = now() - interval '1 hour' where id = $1`, [approvalId]);
    expect(await workerTick()).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
    expect(await outbox(approvalId)).toMatchObject({ delivered: true, attempts: 3 });
  });

  it('the same approval sent twice at once to two function instances: one decision, one audit event, one signal', async () => {
    const approvalId = await waitingApproval();
    const a = instance();
    const b = instance();
    const [bobA, bobB] = await Promise.all([signIn(a.server, 'bob@example.test'), signIn(b.server, 'bob@example.test')]);
    a.waited.length = 0;
    b.waited.length = 0;

    const [r1, r2] = await Promise.all([bobA.approve(approvalId), bobB.approve(approvalId)]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    expect([r1.body, r2.body].find((body) => (body as { code?: string }).code)).toMatchObject({ code: 'APPROVAL_ALREADY_DECIDED' });
    await Promise.all([...a.waited, ...b.waited]);

    expect(sent).toHaveLength(1);
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: true, attempts: 1 });
    expect((await auditActions(admin, approvalId)).filter((x) => x.action === 'approval.approved')).toHaveLength(1);
    // A platform retry arriving later is refused the same way and changes nothing.
    expect((await bobA.approve(approvalId)).status).toBe(409);
    expect(sent).toHaveLength(1);
  });

  it('duplicate signal delivery (crash between the signal and the delivered marker) is the identical decision and changes nothing else', async () => {
    const approvalId = await waitingApproval();
    const { server, waited } = instance();
    const bob = await signIn(server, 'bob@example.test');
    waited.length = 0;

    // The signal reaches Temporal, but recording "delivered" fails: the instance died between the two.
    const restore = await failApprovalUpdatesWhen(`new.signal_delivered_at is not null`);
    try {
      expect((await bob.approve(approvalId)).status).toBe(200);
      await Promise.all(waited);
    } finally {
      await restore();
    }
    expect(sent).toHaveLength(1);
    expect(await outbox(approvalId)).toMatchObject({ delivered: false, attempts: 1 });

    // The worker cannot know the first signal arrived, so it sends the same decision again.
    await admin.query(`update approval_requests set signal_last_attempt_at = now() - interval '1 hour' where id = $1`, [approvalId]);
    expect(await workerTick()).toEqual({ delivered: 1, notNeeded: 0, failed: 0 });
    expect(gateway.signals).toHaveLength(1);
    expect(gateway.signals[0]?.signal).toMatchObject({ approvalId, decision: 'APPROVED', decidedBy: approverId });
    expect(sent[0]).toMatchObject({ approvalId, decision: 'APPROVED' }); // same decision in both deliveries
    expect(await outbox(approvalId)).toMatchObject({ status: 'APPROVED', delivered: true });
    expect((await auditActions(admin, approvalId)).filter((x) => x.action === 'approval.approved')).toHaveLength(1);
    // Delivered rows are never claimed again.
    expect(await workerTick()).toEqual({ delivered: 0, notNeeded: 0, failed: 0 });
  });
});
