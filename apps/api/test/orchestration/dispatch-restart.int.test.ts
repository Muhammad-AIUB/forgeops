import { createHash, generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { Context } from '@temporalio/activity';
import { CancelledFailure, WorkflowFailedError } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DefaultLogger, Runtime, Worker, bundleWorkflowCode, type WorkflowBundleWithSourceMap } from '@temporalio/worker';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  DISPATCH_PROTOCOL_VERSION,
  INTERPRETER_WORKFLOW_TYPE,
  canonicalJson,
  findActivity,
  temporalWorkflowIdFor,
  type ExecutionSnapshot,
  type SignedJob,
} from '@forgeops/contracts';
import { ControlPlaneActivities, dispatchPlanFor } from '../../src/orchestration/activities/control-plane.activities';
import type { InterpreterActivities, InterpreterResult, StepDispatchPlan } from '../../src/orchestration/activities/activity-types';
import { hashJob } from '../../src/orchestration/dispatch/job-envelope';
import { WorkerRuntimeClient } from '../../src/orchestration/dispatch/worker-runtime.client';
import { WORKFLOW_BUNDLE_IGNORED_MODULES } from '../../src/orchestration/worker/run-control-plane-worker';
import type { ApprovalsService } from '../../src/modules/approvals/approvals.service';
import type { AuditService } from '../../src/modules/audit/audit.service';
import type { ExecutionControlService } from '../../src/modules/execution/execution-control.service';
import type { ExecutionService } from '../../src/modules/execution/execution.service';
import type { DispatchKeyStore } from '../../src/orchestration/dispatch/dispatch-keys';

/**
 * C-1: a Worker Runtime restart must not use up a step's retries. These tests run the REAL dispatch activity
 * (ControlPlaneActivities.dispatchStep, real WorkerRuntimeClient over real sockets, real Ed25519 signatures)
 * inside the real interpreter workflow on an ephemeral Temporal dev server, so Temporal's own retry policy
 * (from dispatchPlanFor) decides when a try happens. The Worker Runtime is a small fake that verifies job
 * signatures and answers like the real one; the Execution module is a recorder.
 *
 * Backoff is shortened (200 ms) so the tests are fast; the try arithmetic is the production one.
 */
const TEMPORAL_CLI = process.env.TEMPORAL_CLI_PATH ?? 'C:\\Users\\mdjub\\AppData\\Local\\Programs\\Temporal\\temporal.exe';

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundleWithSourceMap;

beforeAll(async () => {
  // ERROR: every retried try is an expected "Activity failed" warning here.
  Runtime.install({ logger: new DefaultLogger('ERROR') });
  env = await TestWorkflowEnvironment.createLocal({
    server: { executable: { type: 'existing-path', path: TEMPORAL_CLI } },
  });
  bundle = await bundleWorkflowCode({
    workflowsPath: resolve(__dirname, '../../src/orchestration/workflows/interpreter.workflow.ts'),
    ignoreModules: WORKFLOW_BUNDLE_IGNORED_MODULES,
  });
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

const controlPlane = generateKeyPairSync('ed25519');
const workerRuntime = generateKeyPairSync('ed25519');
const otherControlPlane = generateKeyPairSync('ed25519');

/** core.checksum (Registry maximumAttempts 3) with a 200 ms backoff; Temporal tries cover a 1 s not-ready window → 6. */
const checksum = findActivity('core.checksum', 1)!;
const fastPlan = (windowMs = 1_000, intervalSeconds = 0.2): StepDispatchPlan =>
  dispatchPlanFor(
    'hash-it',
    { timeoutSeconds: 5, retry: { ...checksum.retry, initialIntervalSeconds: intervalSeconds, backoffCoefficient: 1, maximumIntervalSeconds: intervalSeconds } },
    windowMs,
  );

// ---------------------------------------------------------------------------------------------------------
// Fake Worker Runtime: verifies the job signature with the key it trusts, then answers per the script.

interface FakeRuntime {
  port: number;
  url: string;
  requests: number;
  /** Number of requests answered with 503 JOB_PREDATES_RUNTIME before answering normally. */
  fence: number;
  /** Then: number of requests answered with 503 BUSY (refused before execution) before answering normally. */
  busy: number;
  /** Requests that reached the activity (signature valid, not fenced, not busy): the job ran. */
  ran: number;
  /** Output of a successful run (default: the core.checksum digest). */
  output?: (input: Record<string, unknown>) => unknown;
  trustedControlPlaneKey: KeyObject;
  server?: Server;
  start(): Promise<void>;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  const probe = createTcpServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  return port;
}

async function fakeRuntime(): Promise<FakeRuntime> {
  const port = await freePort();
  const runtime: FakeRuntime = {
    port,
    url: `http://127.0.0.1:${port}`,
    requests: 0,
    fence: 0,
    busy: 0,
    ran: 0,
    trustedControlPlaneKey: controlPlane.publicKey,
    async start() {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          runtime.requests += 1;
          const reply = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
          const job = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SignedJob;
          if (!verify(null, Buffer.from(canonicalJson(job.payload)), runtime.trustedControlPlaneKey, Buffer.from(job.signature, 'base64'))) {
            return reply(401, { error: 'INVALID_SIGNATURE' });
          }
          if (runtime.fence > 0) {
            runtime.fence -= 1;
            return reply(503, { error: 'JOB_PREDATES_RUNTIME' });
          }
          if (runtime.busy > 0) {
            runtime.busy -= 1;
            return reply(503, { error: 'BUSY' });
          }
          runtime.ran += 1;
          const input = job.payload.input as Record<string, unknown>;
          const text = String(input.text);
          const payload = {
            protocolVersion: DISPATCH_PROTOCOL_VERSION,
            jobId: job.payload.jobId,
            executionId: job.payload.executionId,
            stepId: job.payload.stepId,
            attempt: job.payload.attempt,
            jobHash: hashJob(job.payload),
            outcome: 'succeeded',
            output: runtime.output ? runtime.output(input) : { algorithm: 'sha256', digest: createHash('sha256').update(text).digest('hex') },
            logs: [],
            completedAt: Date.now(),
          };
          reply(200, { payload, signature: sign(null, Buffer.from(canonicalJson(payload)), workerRuntime.privateKey).toString('base64') });
        });
      });
      await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
      runtime.server = server;
    },
    async stop() {
      const server = runtime.server;
      runtime.server = undefined;
      if (server) await new Promise((r) => server.close(r));
    },
  };
  return runtime;
}

// ---------------------------------------------------------------------------------------------------------
// Harness: real dispatchStep, recorded control activities.

interface Harness {
  activities: InterpreterActivities;
  /** Temporal try number of every dispatchStep invocation. */
  tries: number[];
  recorded: unknown[];
  logLines: string[];
  failures: Array<{ category: string; reason: string }>;
  calls: string[];
}

function harness(
  runtime: FakeRuntime,
  plan: StepDispatchPlan,
  beforeTry: (tryNo: number) => Promise<void> = () => Promise.resolve(),
  /**
   * Simulates the database on these tries: `true` = recordStepResult fails (transaction rolled back, nothing
   * stored); `'hang'` = it never answers (the activity's persistence deadline must end the try).
   */
  recordFailsOn: (tryNo: number) => boolean | 'hang' = () => false,
): Harness {
  const h: Harness = { activities: undefined as never, tries: [], recorded: [], logLines: [], failures: [], calls: [] };
  const execution = {
    recordStepResult: (r: unknown) => {
      const db = recordFailsOn(h.tries[h.tries.length - 1]!);
      if (db === 'hang') return new Promise(() => undefined);
      if (db) return Promise.reject(new Error('connection terminated unexpectedly'));
      h.recorded.push(r);
      return Promise.resolve({ applied: true, duplicate: null });
    },
    appendLog: (_e: string, _s: string, _level: string, line: string) => {
      h.logLines.push(line);
      return Promise.resolve();
    },
  };
  const keys = {
    get: () => ({ controlPlanePrivateKey: controlPlane.privateKey, workerRuntimePublicKeys: [workerRuntime.publicKey], keyIds: { controlPlane: 'cp', workerRuntime: ['wr'] } }),
  };
  const real = new ControlPlaneActivities(
    execution as unknown as ExecutionControlService,
    {} as ApprovalsService,
    { recordBounded: () => Promise.resolve() } as unknown as AuditService,
    keys as unknown as DispatchKeyStore,
    new WorkerRuntimeClient({ WORKER_RUNTIME_URL: runtime.url } as never),
    {} as ExecutionService,
  );
  real.persistenceDeadlineMs = 500; // production: 9 s; short here so hung writes end quickly
  const ok = (name: string) => (): Promise<void> => {
    h.calls.push(name);
    return Promise.resolve();
  };
  h.activities = {
    prepareExecution: () => Promise.resolve([plan]),
    markRunning: ok('markRunning'),
    markStepRunning: ok('markStepRunning'),
    requestApproval: () => Promise.reject(new Error('not used')),
    verifyApprovalDecision: () => Promise.reject(new Error('not used')),
    resumeAfterApproval: ok('resumeAfterApproval'),
    expireApproval: () => Promise.reject(new Error('not used')),
    completeExecution: ok('completeExecution'),
    failExecution: (_id, failure) => {
      h.failures.push({ category: failure.category, reason: failure.reason });
      return Promise.resolve();
    },
    markTimedOut: ok('markTimedOut'),
    markCancelled: ok('markCancelled'),
    cancelPendingApprovals: ok('cancelPendingApprovals'),
    dispatchStep: async (input) => {
      const tryNo = Context.current().info.attempt;
      h.tries.push(tryNo);
      await beforeTry(tryNo);
      return real.dispatchStep(input); // real Temporal activity context (try number, heartbeat, cancellation)
    },
  };
  return h;
}

type SnapshotStep = ExecutionSnapshot['steps'][number];
const CHECKSUM_STEP: SnapshotStep = { id: 'hash-it', name: 'hash-it', activityType: 'core.checksum', activityVersion: 1, inputs: { text: 'hello' }, approvalRequired: false };

function snapshot(step: SnapshotStep = CHECKSUM_STEP): ExecutionSnapshot {
  return {
    executionId: randomUUID(),
    workflowId: randomUUID(),
    workflowName: 'Restart',
    workflowVersionId: randomUUID(),
    versionNumber: 1,
    registryVersion: 'test',
    approvalTimeoutSeconds: 60,
    steps: [step],
  };
}

async function run<T>(
  h: Harness,
  fn: (start: () => ReturnType<typeof env.client.workflow.start>) => Promise<T>,
  step: SnapshotStep = CHECKSUM_STEP,
): Promise<T> {
  const taskQueue = `dispatch-restart-${randomUUID()}`;
  const worker = await Worker.create({ connection: env.nativeConnection, taskQueue, workflowBundle: bundle, activities: h.activities });
  const snap = snapshot(step);
  return worker.runUntil(
    fn(() => env.client.workflow.start(INTERPRETER_WORKFLOW_TYPE, { taskQueue, workflowId: temporalWorkflowIdFor(snap.executionId), args: [snap] })),
  );
}

let runtimes: FakeRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.map((r) => r.stop()));
  runtimes = [];
});
async function newRuntime(): Promise<FakeRuntime> {
  const r = await fakeRuntime();
  runtimes.push(r);
  return r;
}

describe('dispatch across a Worker Runtime restart (C-1, real Temporal retry policy)', () => {
  it('plan: Temporal gets 6 tries while the Registry limit stays 3', () => {
    expect(checksum.retry.maximumAttempts).toBe(3);
    expect(fastPlan().retry.maximumAttempts).toBe(6);
  });

  it('survives a restart: refused, refused, fenced, then succeeds; the result is recorded once', async () => {
    const runtime = await newRuntime();
    runtime.fence = 1;
    const h = harness(runtime, fastPlan(), async (tryNo) => {
      if (tryNo === 3) await runtime.start(); // the runtime comes back during the retries
    });
    const result = await run(h, async (start) => (await start()).result());

    expect(result).toEqual<InterpreterResult>({ status: 'COMPLETED' });
    expect(h.tries).toEqual([1, 2, 3, 4]); // try 4 is beyond the Registry limit of 3: only "not ready" got here
    expect(runtime.requests).toBe(2); // tries 1–2 never connected; try 3 fenced; try 4 ran
    expect(h.recorded).toHaveLength(1);
    expect(h.recorded[0]).toMatchObject({ stepId: 'hash-it', attempt: 1, outcome: 'succeeded' });
    expect(h.logLines).toEqual([
      'Try 1 of up to 6: Worker Runtime not ready (no connection); the job was not run; retrying',
      'Try 2 of up to 6: Worker Runtime not ready (no connection); the job was not run; retrying',
      'Try 3 of up to 6: Worker Runtime not ready (503 JOB_PREDATES_RUNTIME); the job was not run; retrying',
    ]);
    expect(h.failures).toEqual([]);
    expect(h.calls).toContain('completeExecution');
  });

  it('the same restart with a plan recorded before C-1 (3 Temporal tries) fails at try 3, as before', async () => {
    const runtime = await newRuntime();
    runtime.fence = 1;
    const oldPlan = fastPlan(0); // window 0 → Temporal tries = Registry limit (3)
    expect(oldPlan.retry.maximumAttempts).toBe(3);
    const h = harness(runtime, oldPlan, async (tryNo) => {
      if (tryNo === 3) await runtime.start();
    });
    const result = await run(h, async (start) => (await start()).result());
    expect(result).toEqual({ status: 'FAILED', stepId: 'hash-it' });
    expect(h.tries).toEqual([1, 2, 3]);
    expect(h.failures).toEqual([{ category: 'INFRASTRUCTURE', reason: 'Worker Runtime not ready (503 JOB_PREDATES_RUNTIME) on try 3 of 3; no tries left' }]);
    expect(h.recorded).toEqual([]);
  });

  it('a runtime that stays down ends the step after the last try with a clear failure, nothing recorded', async () => {
    const runtime = await newRuntime(); // never started
    const h = harness(runtime, fastPlan());
    const result = await run(h, async (start) => (await start()).result());
    expect(result).toEqual({ status: 'FAILED', stepId: 'hash-it' });
    expect(h.tries).toEqual([1, 2, 3, 4, 5, 6]);
    expect(h.logLines).toHaveLength(5);
    expect(h.logLines.map((l) => l.split(':')[0])).toEqual(['Try 1 of up to 6', 'Try 2 of up to 6', 'Try 3 of up to 6', 'Try 4 of up to 6', 'Try 5 of up to 6']);
    expect(h.failures).toEqual([{ category: 'INFRASTRUCTURE', reason: 'Worker Runtime not ready (no connection) on try 6 of 6; no tries left' }]);
    expect(h.recorded).toEqual([]);
  });

  it('a key mismatch (runtime trusts another Control Plane key) fails permanently on the first try', async () => {
    const runtime = await newRuntime();
    runtime.trustedControlPlaneKey = otherControlPlane.publicKey;
    await runtime.start();
    const h = harness(runtime, fastPlan());
    const result = await run(h, async (start) => (await start()).result());
    expect(result).toEqual({ status: 'FAILED', stepId: 'hash-it' });
    expect(h.tries).toEqual([1]);
    expect(h.failures).toEqual([{ category: 'PERMANENT', reason: 'Worker Runtime rejected the job (401 INVALID_SIGNATURE)' }]);
    expect(h.logLines).toEqual([]);
    expect(h.recorded).toEqual([]);
  });

  it('cancellation during the retry wait ends the execution at once, without another try', async () => {
    const runtime = await newRuntime(); // down
    // 30 s between tries: the cancel must not wait for it.
    const h = harness(runtime, fastPlan(60_000, 30));
    const started = Date.now();
    const outcome = await run(h, async (start) => {
      const handle = await start();
      const deadline = Date.now() + 10_000;
      while (h.logLines.length < 1) {
        if (Date.now() > deadline) throw new Error('first try did not fail in time');
        await new Promise((r) => setTimeout(r, 50));
      }
      await handle.cancel();
      return handle.result().then(
        () => 'completed',
        (err: unknown) => (err instanceof WorkflowFailedError && err.cause instanceof CancelledFailure ? 'cancelled' : String(err)),
      );
    });
    expect(outcome).toBe('cancelled');
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(h.tries).toEqual([1]);
    expect(h.calls.slice(-2)).toEqual(['cancelPendingApprovals', 'markCancelled']);
    expect(h.recorded).toEqual([]);
  });
});

describe('errors after the job ran stay within the Registry limit (Medium-1, real Temporal retry policy)', () => {
  const deploy = findActivity('release.simulated-deploy', 1)!;
  const DEPLOY_STEP: SnapshotStep = {
    id: 'deploy',
    name: 'deploy',
    activityType: 'release.simulated-deploy',
    activityVersion: 1,
    inputs: { environment: 'staging', version: 'v1.0.0' },
    approvalRequired: false, // the approval gate is not under test here
  };
  /** release.simulated-deploy (Registry maximumAttempts 2) with the same fast backoff: Temporal still gets 6 tries. */
  const deployPlan = (): StepDispatchPlan =>
    dispatchPlanFor('deploy', { timeoutSeconds: 5, retry: { ...deploy.retry, initialIntervalSeconds: 0.2, backoffCoefficient: 1, maximumIntervalSeconds: 0.2 } }, 1_000);
  const deployOutput = (input: Record<string, unknown>) => ({ simulated: true, environment: input.environment, version: input.version, deploymentRef: 'sim-1' });

  it('plans: 6 Temporal tries for both, Registry limits 3 and 2', () => {
    expect(fastPlan().retry.maximumAttempts).toBe(6);
    expect(deploy.retry.maximumAttempts).toBe(2);
    expect(deployPlan().retry.maximumAttempts).toBe(6);
  });

  it('core.checksum: the result cannot be recorded → the job runs at most 3 times, not 6', async () => {
    const runtime = await newRuntime();
    await runtime.start();
    const h = harness(runtime, fastPlan(), undefined, () => true);
    const result = await run(h, async (start) => (await start()).result());
    expect(result).toEqual({ status: 'FAILED', stepId: 'hash-it' });
    expect(h.tries).toEqual([1, 2, 3]); // before the fix: [1, 2, 3, 4, 5, 6]
    expect(runtime.ran).toBe(3);
    expect(h.recorded).toEqual([]);
    expect(h.failures).toEqual([
      { category: 'INFRASTRUCTURE', reason: 'recordStepResult failed on try 3; the job may have run, so it is not retried beyond try 3' },
    ]);
  });

  it('release.simulated-deploy: the result cannot be recorded → the job runs at most 2 times, not 6', async () => {
    const runtime = await newRuntime();
    runtime.output = deployOutput;
    await runtime.start();
    const h = harness(runtime, deployPlan(), undefined, () => true);
    const result = await run(h, async (start) => (await start()).result(), DEPLOY_STEP);
    expect(result).toEqual({ status: 'FAILED', stepId: 'deploy' });
    expect(h.tries).toEqual([1, 2]); // before the fix: [1, 2, 3, 4, 5, 6]
    expect(runtime.ran).toBe(2);
    expect(h.recorded).toEqual([]);
    expect(h.failures).toEqual([
      { category: 'INFRASTRUCTURE', reason: 'recordStepResult failed on try 2; the job may have run, so it is not retried beyond try 2' },
    ]);
  });

  it('a recording failure that clears is retried within the limit and the result is recorded once', async () => {
    const runtime = await newRuntime();
    await runtime.start();
    const h = harness(runtime, fastPlan(), undefined, (tryNo) => tryNo === 1);
    const result = await run(h, async (start) => (await start()).result());
    expect(result).toEqual({ status: 'COMPLETED' });
    expect(h.tries).toEqual([1, 2]);
    expect(runtime.ran).toBe(2); // at-least-once delivery: the job ran again on try 2
    expect(h.recorded).toHaveLength(1); // recorded once
    expect(h.failures).toEqual([]);
  });

  it('503 BUSY (refused before execution) is retried beyond the Registry limit and then succeeds', async () => {
    const runtime = await newRuntime();
    runtime.busy = 3;
    await runtime.start();
    const h = harness(runtime, fastPlan());
    const result = await run(h, async (start) => (await start()).result());
    expect(result).toEqual({ status: 'COMPLETED' });
    expect(h.tries).toEqual([1, 2, 3, 4]); // try 4 is beyond the Registry limit of 3
    expect(runtime.requests).toBe(4);
    expect(runtime.ran).toBe(1);
    expect(h.logLines).toEqual([
      'Try 1 of up to 6: Worker Runtime not ready (503 BUSY); the job was not run; retrying',
      'Try 2 of up to 6: Worker Runtime not ready (503 BUSY); the job was not run; retrying',
      'Try 3 of up to 6: Worker Runtime not ready (503 BUSY); the job was not run; retrying',
    ]);
    expect(h.recorded).toHaveLength(1);
  });

  it('known limitation (Medium-2): "not ready" tries use up Temporal try numbers, so a run on try 3 gets no retry', async () => {
    const runtime = await newRuntime(); // down for tries 1–2
    const h = harness(
      runtime,
      fastPlan(),
      async (tryNo) => {
        if (tryNo === 3) await runtime.start();
      },
      () => true,
    );
    const result = await run(h, async (start) => (await start()).result());
    expect(result).toEqual({ status: 'FAILED', stepId: 'hash-it' });
    expect(h.tries).toEqual([1, 2, 3]);
    expect(runtime.ran).toBe(1); // only one try ran the job, yet the step is not retried (safe, but fewer retries)
    expect(h.failures[0]!.reason).toContain('not retried beyond try 3');
  });

  it('a recording that HANGS is ended by the persistence deadline: core.checksum runs 3 times, not 6', async () => {
    const runtime = await newRuntime();
    await runtime.start();
    const h = harness(runtime, fastPlan(), undefined, () => 'hang');
    const result = await run(h, async (start) => (await start()).result());
    expect(result).toEqual({ status: 'FAILED', stepId: 'hash-it' });
    expect(h.tries).toEqual([1, 2, 3]);
    expect(runtime.ran).toBe(3);
    expect(h.failures).toEqual([
      { category: 'INFRASTRUCTURE', reason: 'recordStepResult timed out on try 3; the job may have run, so it is not retried beyond try 3' },
    ]);
  });

  it('a recording that HANGS: release.simulated-deploy runs 2 times, not 6', async () => {
    const runtime = await newRuntime();
    runtime.output = deployOutput;
    await runtime.start();
    const h = harness(runtime, deployPlan(), undefined, () => 'hang');
    const result = await run(h, async (start) => (await start()).result(), DEPLOY_STEP);
    expect(result).toEqual({ status: 'FAILED', stepId: 'deploy' });
    expect(h.tries).toEqual([1, 2]);
    expect(runtime.ran).toBe(2);
    expect(h.failures[0]!.reason).toBe('recordStepResult timed out on try 2; the job may have run, so it is not retried beyond try 2');
  });

  it('a try above the Registry limit cannot run another job: BUSY ×3, the job runs on try 4, its recording fails → no try 5', async () => {
    const runtime = await newRuntime();
    runtime.busy = 3;
    await runtime.start();
    const h = harness(runtime, fastPlan(), undefined, (tryNo) => tryNo === 4);
    const result = await run(h, async (start) => (await start()).result());
    expect(result).toEqual({ status: 'FAILED', stepId: 'hash-it' });
    expect(h.tries).toEqual([1, 2, 3, 4]);
    expect(runtime.ran).toBe(1);
    expect(h.failures[0]!.reason).toBe('recordStepResult failed on try 4; the job may have run, so it is not retried beyond try 3');
  });
});
