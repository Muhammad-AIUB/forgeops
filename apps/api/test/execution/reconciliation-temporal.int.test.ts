import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DefaultLogger, Runtime } from '@temporalio/worker';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { temporalWorkflowIdFor, type ExecutionSnapshot } from '@forgeops/contracts';
import { loadConfig } from '../../src/common/config/config';
import { AuditService } from '../../src/modules/audit/audit.service';
import { ExecutionControlService } from '../../src/modules/execution/execution-control.service';
import { ExecutionReconciliationService } from '../../src/modules/execution/execution-reconciliation.service';
import { ExecutionStateStore } from '../../src/modules/execution/execution-state.store';
import { TemporalClientGateway } from '../../src/modules/execution/temporal/temporal-client.gateway';
import { TemporalGateway } from '../../src/modules/execution/temporal/temporal-gateway';
import { createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';
import { createPublishedWorkflow, executionRow, startExecution, type WorkflowFixture } from './fixtures';

/**
 * M-1 against REAL Temporal: two ephemeral dev servers started from the installed Temporal CLI (the same approach
 * as interpreter.int.test.ts; the shared server on localhost:7233 is not used). Executions are started through the
 * API on the "right" cluster; no worker runs, so their interpreter workflows stay RUNNING until the test acts.
 *
 *  - "wrong address": a gateway pointed at the other cluster (same namespace `default`) answers WorkflowNotFound
 *    for every execution, which is what the breaker must recognise even when executions become due one by one.
 *  - "wrong namespace": a gateway whose namespace does not exist answers NamespaceNotFound, an uncertain error that
 *    must never fail anything.
 */
const TEMPORAL_CLI = process.env.TEMPORAL_CLI_PATH ?? 'C:\\Users\\mdjub\\AppData\\Local\\Programs\\Temporal\\temporal.exe';

/** Starts real workflows unless told to skip (an execution row whose workflow does not exist: "genuinely missing"). */
class SelectiveGateway extends TemporalClientGateway {
  skipNextStart = false;
  override async startExecution(snapshot: ExecutionSnapshot): Promise<{ temporalWorkflowId: string }> {
    if (this.skipNextStart) {
      this.skipNextStart = false;
      return { temporalWorkflowId: temporalWorkflowIdFor(snapshot.executionId) };
    }
    return super.startExecution(snapshot);
  }
}

describe('Reconciliation breaker against real Temporal (M-1)', () => {
  let right: TestWorkflowEnvironment;
  let other: TestWorkflowEnvironment;
  let ctx: TestContext;
  let rightGateway: SelectiveGateway;
  let healthy: ExecutionReconciliationService;
  let wrongAddress: ExecutionReconciliationService;
  let wrongNamespace: ExecutionReconciliationService;
  let gateways: TemporalClientGateway[];
  let owner: Session;
  let wf: WorkflowFixture;

  const gatewayFor = (address: string, namespace = 'default'): TemporalClientGateway =>
    new TemporalClientGateway(
      loadConfig({ DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused', TEMPORAL_ADDRESS: address, TEMPORAL_NAMESPACE: namespace, TEMPORAL_ENABLED: 'true' }),
    );

  beforeAll(async () => {
    Runtime.install({ logger: new DefaultLogger('WARN') });
    right = await TestWorkflowEnvironment.createLocal({ server: { executable: { type: 'existing-path', path: TEMPORAL_CLI } } });
    other = await TestWorkflowEnvironment.createLocal({ server: { executable: { type: 'existing-path', path: TEMPORAL_CLI } } });
    rightGateway = new SelectiveGateway(
      loadConfig({ DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused', TEMPORAL_ADDRESS: right.address, TEMPORAL_ENABLED: 'true' }),
    );
    ctx = await startTestApp({}, [{ provide: TemporalGateway, useValue: rightGateway }]);
    const store = ctx.app.get(ExecutionStateStore);
    const control = ctx.app.get(ExecutionControlService);
    const audit = ctx.app.get(AuditService);
    const gw = { healthy: rightGateway, wrongAddress: gatewayFor(other.address), wrongNamespace: gatewayFor(right.address, 'no-such-namespace') };
    gateways = [gw.wrongAddress, gw.wrongNamespace];
    healthy = new ExecutionReconciliationService(store, control, gw.healthy, audit);
    wrongAddress = new ExecutionReconciliationService(store, control, gw.wrongAddress, audit);
    wrongNamespace = new ExecutionReconciliationService(store, control, gw.wrongNamespace, audit);
  }, 180_000);

  afterAll(async () => {
    await ctx?.close();
    await rightGateway?.onApplicationShutdown();
    for (const g of gateways ?? []) await g.onApplicationShutdown();
    await right?.teardown();
    await other?.teardown();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.pool);
    const ownerRow = await createUser(ctx.pool, { email: 'ann@example.test', role: 'OWNER', displayName: 'Ann Owner' });
    owner = await login(ctx.app, 'ann@example.test');
    wf = await createPublishedWorkflow(ctx.pool, ownerRow.id);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date());
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const startReal = (n: number) => Promise.all(Array.from({ length: n }, () => startExecution(owner, wf)));
  const statuses = async (ids: string[]) => (await Promise.all(ids.map(async (id) => (await executionRow(ctx.pool, id)).status))) as string[];
  const touch = (ids: string[]) =>
    ids.length === 0 ? Promise.resolve() : ctx.pool.query(`update executions set updated_at = $2 where id = any($1::uuid[])`, [ids, new Date(Date.now())]);
  /** One scan after the clock moved past the production recheck/confirmation intervals; `notDue` were just changed. */
  async function tick(service: ExecutionReconciliationService, notDue: string[] = []) {
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await touch(notDue);
    return service.reconcileOrphanedExecutions();
  }

  it('sanity: the right cluster knows the workflows, the other cluster does not', async () => {
    const [a] = await startReal(1);
    expect(await rightGateway.describeWorkflow(a!)).toBe('running');
    expect(await gatewayFor(other.address).describeWorkflow(a!)).toBe('not_found');
  });

  it('terminated workflows on a healthy cluster are failed, running ones are left alone', async () => {
    const [a, b, c] = (await startReal(3)) as [string, string, string];
    await right.client.workflow.getHandle(temporalWorkflowIdFor(a)).terminate('M-1 test');
    // A is the only one due; B and C are not. `terminated` is definitive: no probe, no confirmation.
    expect(await tick(healthy, [b, c])).toMatchObject({ checked: 1, reconciledFailed: 1, suspectedMisconfiguration: false });
    expect(await statuses([a, b, c])).toEqual(['FAILED', 'QUEUED', 'QUEUED']);
    // Everything else is running: nothing more happens.
    expect(await tick(healthy)).toMatchObject({ reconciledFailed: 0, running: 2 });
  });

  it('a genuinely missing workflow on a healthy cluster is failed only after the confirming second check', async () => {
    rightGateway.skipNextStart = true;
    const [missing] = await startReal(1);
    const [b, c] = (await startReal(2)) as [string, string];
    expect(await rightGateway.describeWorkflow(missing!)).toBe('not_found');
    expect(await tick(healthy, [b, c])).toMatchObject({ checked: 1, deferred: 1, reconciledFailed: 0 });
    expect((await statuses([missing!]))[0]).toBe('QUEUED');
    // Second `not_found`: other workflows are found by the probe (running), so the namespace is healthy.
    expect(await tick(healthy, [b, c])).toMatchObject({ checked: 1, reconciledFailed: 1, suspectedMisconfiguration: false });
    expect(await statuses([missing!, b, c])).toEqual(['FAILED', 'QUEUED', 'QUEUED']);
  });

  it('WRONG ADDRESS (same namespace), executions due one by one: nothing is failed', async () => {
    const ids = (await startReal(4)) as [string, string, string, string];
    const [a, b, c, d] = ids;
    // Staggered due times, as in production: A first, then B joins, then C, then D.
    expect(await tick(wrongAddress, [b, c, d])).toMatchObject({ checked: 1, reconciledFailed: 0, suspectedMisconfiguration: false });
    // Before the fix, A was failed here: only two `not_found` in this scan, fewer than the breaker's three.
    expect(await tick(wrongAddress, [c, d])).toMatchObject({ checked: 2, reconciledFailed: 0, suspectedMisconfiguration: true });
    expect(await tick(wrongAddress, [d])).toMatchObject({ reconciledFailed: 0, suspectedMisconfiguration: true });
    expect(await tick(wrongAddress)).toMatchObject({ reconciledFailed: 0, suspectedMisconfiguration: true });
    expect(await statuses(ids)).toEqual(['QUEUED', 'QUEUED', 'QUEUED', 'QUEUED']);
    // The real cluster still runs every one of them.
    for (const id of [a, b, c, d]) expect(await rightGateway.describeWorkflow(id)).toBe('running');
  });

  it('WRONG ADDRESS, one execution due per tick across separate ticks: nothing is failed', async () => {
    const [a, b, c] = (await startReal(3)) as [string, string, string];
    for (const notDue of [[b, c], [a, c], [a, b], [b, c]]) {
      expect(await tick(wrongAddress, notDue)).toMatchObject({ checked: 1, reconciledFailed: 0 });
    }
    expect(await statuses([a, b, c])).toEqual(['QUEUED', 'QUEUED', 'QUEUED']);
  });

  it('WRONG NAMESPACE: the answer is uncertain (not `not_found`), the scan is unavailable, nothing is failed', async () => {
    const [a, b, c] = (await startReal(3)) as [string, string, string];
    await expect(gatewayFor(right.address, 'no-such-namespace').describeWorkflow(a)).rejects.toMatchObject({ code: 'TEMPORAL_UNAVAILABLE' });
    for (let i = 0; i < 3; i++) expect(await tick(wrongNamespace)).toMatchObject({ temporalUnavailable: true, reconciledFailed: 0, checked: 0 });
    expect(await statuses([a, b, c])).toEqual(['QUEUED', 'QUEUED', 'QUEUED']);
  });
});
