import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Context } from '@temporalio/activity';
import { readFileSync } from 'node:fs';
import { ApplicationFailure, CancelledFailure, WorkflowFailedError } from '@temporalio/client';
import { historyFromJSON } from '@temporalio/common/lib/proto-utils';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DefaultLogger, Runtime, Worker, bundleWorkflowCode, type WorkflowBundleWithSourceMap } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  APPROVAL_DECISION_SIGNAL,
  CONTROL_PLANE_TASK_QUEUE,
  INTERPRETER_WORKFLOW_TYPE,
  temporalWorkflowIdFor,
  type ApprovalStatus,
  type ExecutionSnapshot,
} from '@forgeops/contracts';
import type {
  DispatchStepInput,
  InterpreterActivities,
  InterpreterResult,
  StepDispatchPlan,
} from '../../src/orchestration/activities/activity-types';
import { WORKFLOW_BUNDLE_IGNORED_MODULES } from '../../src/orchestration/worker/run-control-plane-worker';
import type { ApprovalDecisionSignal } from '../../src/modules/execution/temporal/temporal-gateway';
import { TemporalClientGateway } from '../../src/modules/execution/temporal/temporal-client.gateway';
import { loadConfig } from '../../src/common/config/config';
import { AppError } from '../../src/common/errors/app-error';
import { classifySignalError } from '../../src/modules/approvals/signal-delivery';

/**
 * Interpreter workflow tests against a local, ephemeral Temporal dev server started from the already
 * installed Temporal CLI (no binary download). The shared dev server on localhost:7233 is not used.
 * Activities are mocked: these tests cover the interpreter's ordering, approval, failure and
 * cancellation behaviour, not the modules behind the activities.
 */
const TEMPORAL_CLI = process.env.TEMPORAL_CLI_PATH ?? 'C:\\Users\\mdjub\\AppData\\Local\\Programs\\Temporal\\temporal.exe';

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundleWithSourceMap;

beforeAll(async () => {
  Runtime.install({ logger: new DefaultLogger('WARN') });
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

function snapshot(steps: Array<{ id: string; approval?: boolean }>, approvalTimeoutSeconds = 60): ExecutionSnapshot {
  return {
    executionId: randomUUID(),
    workflowId: randomUUID(),
    workflowName: 'Release',
    workflowVersionId: randomUUID(),
    versionNumber: 1,
    registryVersion: 'test',
    approvalTimeoutSeconds,
    steps: steps.map((s) => ({
      id: s.id,
      name: s.id,
      activityType: s.approval ? 'release.simulated-deploy' : 'core.log-message',
      activityVersion: 1,
      inputs: s.approval ? { environment: 'staging', version: 'v1' } : { message: s.id },
      approvalRequired: s.approval === true,
    })),
  };
}

const plan = (stepId: string, maximumAttempts = 3): StepDispatchPlan => ({
  stepId,
  startToCloseTimeoutMs: 10_000,
  heartbeatTimeoutMs: 2_000,
  retry: { maximumAttempts, initialIntervalMs: 50, backoffCoefficient: 1, maximumIntervalMs: 50 },
});

interface Harness {
  calls: string[];
  dispatchTries: Map<string, number>;
  activities: InterpreterActivities;
  /** Resolves when requestApproval has been called for a step. */
  approvalRequested: (stepId: string) => Promise<string>;
}

function harness(
  options: {
    dispatch?: (input: DispatchStepInput) => Promise<void>;
    maximumAttempts?: number;
    markRunning?: () => Promise<void>;
    /** Final status the (simulated) Approvals module reports when the timer expires the approval. */
    expiryStatus?: ApprovalStatus;
  } = {},
): Harness {
  const calls: string[] = [];
  committed.clear();
  const dispatchTries = new Map<string, number>();
  const waiters = new Map<string, (approvalId: string) => void>();
  const requested = new Map<string, string>();
  const ok = (name: string) => (...args: unknown[]): Promise<void> => {
    calls.push(`${name}${args.length > 1 && typeof args[1] === 'string' ? `:${args[1]}` : ''}`);
    return Promise.resolve();
  };
  const activities: InterpreterActivities = {
    prepareExecution: (input) => {
      calls.push('prepareExecution');
      return Promise.resolve(input.steps.map((s) => plan(s.id, options.maximumAttempts)));
    },
    markRunning: (id) => (options.markRunning ? (calls.push('markRunning'), options.markRunning()) : ok('markRunning')(id)),
    markStepRunning: (_id, stepId) => ok('markStepRunning')(_id, stepId),
    requestApproval: (input) => {
      calls.push(`requestApproval:${input.step.id}`);
      const approvalId = `approval-${input.step.id}`;
      requested.set(input.step.id, approvalId);
      waiters.get(input.step.id)?.(approvalId);
      return Promise.resolve({ approvalId });
    },
    verifyApprovalDecision: (input) => Promise.resolve(committed.get(input.approvalId) ?? 'UNVERIFIED'),
    resumeAfterApproval: (_id, stepId) => ok('resumeAfterApproval')(_id, stepId),
    expireApproval: (approvalId) => {
      calls.push(`expireApproval:${approvalId}`);
      return Promise.resolve({ status: options.expiryStatus ?? 'EXPIRED' });
    },
    completeExecution: ok('completeExecution'),
    failExecution: (_id, failure) => {
      calls.push(`failExecution:${failure.category}:${failure.stepId ?? ''}`);
      return Promise.resolve();
    },
    markTimedOut: (_id, failure) => {
      calls.push(`markTimedOut:${failure.stepId ?? ''}`);
      return Promise.resolve();
    },
    markCancelled: ok('markCancelled'),
    cancelPendingApprovals: ok('cancelPendingApprovals'),
    dispatchStep: async (input) => {
      calls.push(`dispatchStep:${input.stepId}`);
      dispatchTries.set(input.stepId, (dispatchTries.get(input.stepId) ?? 0) + 1);
      expect(input.attempt).toBe(1); // logical attempt is stable across Temporal retries (ADR-001 F6)
      await options.dispatch?.(input);
      return { outcome: 'succeeded', duplicate: null };
    },
  };
  return {
    calls,
    dispatchTries,
    activities,
    approvalRequested: (stepId) =>
      requested.has(stepId)
        ? Promise.resolve(requested.get(stepId)!)
        : new Promise((resolveWaiter) => waiters.set(stepId, resolveWaiter)),
  };
}

async function withWorker<T>(h: Harness, fn: (taskQueue: string) => Promise<T>, taskQueue = `interpreter-test-${randomUUID()}`): Promise<T> {
  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue,
    workflowBundle: bundle,
    activities: h.activities,
  });
  return worker.runUntil(fn(taskQueue));
}

function start(taskQueue: string, snap: ExecutionSnapshot) {
  return env.client.workflow.start(INTERPRETER_WORKFLOW_TYPE, {
    taskQueue,
    workflowId: temporalWorkflowIdFor(snap.executionId),
    args: [snap],
  });
}

/** Decisions committed by the (simulated) Approvals module; verifyApprovalDecision reads these, not the signal. */
const committed = new Map<string, 'APPROVED' | 'REJECTED'>();

function decision(stepId: string, approvalId: string, value: 'APPROVED' | 'REJECTED', commit = true): ApprovalDecisionSignal {
  if (commit) committed.set(approvalId, value);
  return { approvalId, stepId, decision: value, decidedBy: randomUUID(), reason: null };
}

/** Wait until the predicate holds (polls the in-process call log). */
async function until(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('executionInterpreter', () => {
  it('runs steps in array order and completes', async () => {
    const h = harness();
    const result = await withWorker(h, async (tq) => (await start(tq, snapshot([{ id: 'a' }, { id: 'b' }, { id: 'c' }]))).result());
    expect(result).toEqual<InterpreterResult>({ status: 'COMPLETED' });
    expect(h.calls).toEqual([
      'prepareExecution',
      'markRunning',
      'markStepRunning:a',
      'dispatchStep:a',
      'markStepRunning:b',
      'dispatchStep:b',
      'markStepRunning:c',
      'dispatchStep:c',
      'completeExecution',
    ]);
  });

  it('waits for approval and continues when approved', async () => {
    const h = harness();
    const result = await withWorker(h, async (tq) => {
      const handle = await start(tq, snapshot([{ id: 'prep' }, { id: 'deploy', approval: true }]));
      const approvalId = await h.approvalRequested('deploy');
      expect(h.calls).not.toContain('dispatchStep:deploy');
      // A decision for a different approval id is ignored.
      await handle.signal(APPROVAL_DECISION_SIGNAL, decision('deploy', 'stale-approval', 'REJECTED', false));
      await handle.signal(APPROVAL_DECISION_SIGNAL, decision('deploy', approvalId, 'APPROVED'));
      return handle.result();
    });
    expect(result).toEqual({ status: 'COMPLETED' });
    expect(h.calls).toEqual([
      'prepareExecution',
      'markRunning',
      'markStepRunning:prep',
      'dispatchStep:prep',
      'requestApproval:deploy',
      'resumeAfterApproval:deploy',
      'markStepRunning:deploy',
      'dispatchStep:deploy',
      'completeExecution',
    ]);
  });

  it('fails with APPROVAL_REJECTED and never dispatches later steps', async () => {
    const h = harness();
    const result = await withWorker(h, async (tq) => {
      const handle = await start(tq, snapshot([{ id: 'deploy', approval: true }, { id: 'after' }]));
      const approvalId = await h.approvalRequested('deploy');
      await handle.signal(APPROVAL_DECISION_SIGNAL, decision('deploy', approvalId, 'REJECTED'));
      return handle.result();
    });
    expect(result).toEqual({ status: 'FAILED', stepId: 'deploy' });
    expect(h.calls).toContain('failExecution:APPROVAL_REJECTED:deploy');
    expect(h.calls.filter((c) => c.startsWith('dispatchStep'))).toEqual([]);
    expect(h.calls).not.toContain('completeExecution');
  });

  it('refuses a forged approval signal that has no committed decision (security review M3)', async () => {
    const h = harness();
    const result = await withWorker(h, async (tq) => {
      const handle = await start(tq, snapshot([{ id: 'deploy', approval: true }, { id: 'after' }]));
      const approvalId = await h.approvalRequested('deploy');
      await handle.signal(APPROVAL_DECISION_SIGNAL, decision('deploy', approvalId, 'APPROVED', false));
      return handle.result();
    });
    expect(result).toEqual({ status: 'FAILED', stepId: 'deploy' });
    expect(h.calls).toContain('failExecution:PERMANENT:deploy');
    expect(h.calls.filter((c) => c.startsWith('dispatchStep'))).toEqual([]);
    expect(h.calls).not.toContain('resumeAfterApproval:deploy');
  });

  it('times out an unanswered approval: expires it and marks TIMED_OUT', async () => {
    const h = harness();
    const result = await withWorker(h, async (tq) =>
      (await start(tq, snapshot([{ id: 'deploy', approval: true }, { id: 'after' }], 2))).result(),
    );
    expect(result).toEqual({ status: 'TIMED_OUT', stepId: 'deploy' });
    expect(h.calls.slice(-2)).toEqual(['expireApproval:approval-deploy', 'markTimedOut:deploy']);
    expect(h.calls.filter((c) => c.startsWith('dispatchStep'))).toEqual([]);
  });

  it('follows an approval that committed before the timeout although its signal was lost (L4)', async () => {
    const h = harness({ expiryStatus: 'APPROVED' });
    committed.set('approval-deploy', 'APPROVED');
    const result = await withWorker(h, async (tq) =>
      (await start(tq, snapshot([{ id: 'deploy', approval: true }, { id: 'after' }], 2))).result(),
    );
    expect(result).toEqual({ status: 'COMPLETED' });
    expect(h.calls).toEqual([
      'prepareExecution',
      'markRunning',
      'requestApproval:deploy',
      'expireApproval:approval-deploy',
      'resumeAfterApproval:deploy',
      'markStepRunning:deploy',
      'dispatchStep:deploy',
      'markStepRunning:after',
      'dispatchStep:after',
      'completeExecution',
    ]);
    expect(h.calls).not.toContain('markTimedOut:deploy');
  });

  it('follows a rejection that committed before the timeout (L4)', async () => {
    const h = harness({ expiryStatus: 'REJECTED' });
    committed.set('approval-deploy', 'REJECTED');
    const result = await withWorker(h, async (tq) =>
      (await start(tq, snapshot([{ id: 'deploy', approval: true }, { id: 'after' }], 2))).result(),
    );
    expect(result).toEqual({ status: 'FAILED', stepId: 'deploy' });
    expect(h.calls.slice(-2)).toEqual(['expireApproval:approval-deploy', 'failExecution:APPROVAL_REJECTED:deploy']);
    expect(h.calls.filter((c) => c.startsWith('dispatchStep'))).toEqual([]);
  });

  it('still verifies a committed-first decision: an unverifiable record fails the execution (L4)', async () => {
    const h = harness({ expiryStatus: 'APPROVED' }); // nothing in `committed`: verification answers UNVERIFIED
    const result = await withWorker(h, async (tq) =>
      (await start(tq, snapshot([{ id: 'deploy', approval: true }], 2))).result(),
    );
    expect(result).toEqual({ status: 'FAILED', stepId: 'deploy' });
    expect(h.calls).toContain('failExecution:PERMANENT:deploy');
    expect(h.calls).not.toContain('resumeAfterApproval:deploy');
  });

  it('times out as before when the approval was cancelled rather than decided', async () => {
    const h = harness({ expiryStatus: 'CANCELLED' });
    const result = await withWorker(h, async (tq) =>
      (await start(tq, snapshot([{ id: 'deploy', approval: true }], 2))).result(),
    );
    expect(result).toEqual({ status: 'TIMED_OUT', stepId: 'deploy' });
    expect(h.calls.slice(-2)).toEqual(['expireApproval:approval-deploy', 'markTimedOut:deploy']);
  });

  it('fails the execution after retries are exhausted', async () => {
    const h = harness({
      maximumAttempts: 3,
      dispatch: () => Promise.reject(ApplicationFailure.retryable('Worker Runtime unreachable', 'INFRASTRUCTURE')),
    });
    const result = await withWorker(h, async (tq) => (await start(tq, snapshot([{ id: 'a' }, { id: 'b' }]))).result());
    expect(result).toEqual({ status: 'FAILED', stepId: 'a' });
    expect(h.dispatchTries.get('a')).toBe(3);
    expect(h.calls).toContain('failExecution:INFRASTRUCTURE:a');
    expect(h.calls).not.toContain('dispatchStep:b');
  });

  it('does not retry a non-retryable INVALID_RESULT', async () => {
    const h = harness({
      maximumAttempts: 5,
      dispatch: () => Promise.reject(ApplicationFailure.nonRetryable('Worker Runtime result rejected (signature)', 'INVALID_RESULT')),
    });
    const result = await withWorker(h, async (tq) => (await start(tq, snapshot([{ id: 'a' }]))).result());
    expect(result).toEqual({ status: 'FAILED', stepId: 'a' });
    expect(h.dispatchTries.get('a')).toBe(1);
    expect(h.calls).toContain('failExecution:INVALID_RESULT:a');
  });

  it('maps a step timeout to the TIMEOUT category', async () => {
    const h = harness({
      maximumAttempts: 1,
      // Never heartbeats: the 2 s heartbeat timeout fires.
      dispatch: () => new Promise((r) => setTimeout(r, 4_000)),
    });
    const result = await withWorker(h, async (tq) => (await start(tq, snapshot([{ id: 'a' }]))).result());
    expect(result).toEqual({ status: 'FAILED', stepId: 'a' });
    expect(h.calls).toContain('failExecution:TIMEOUT:a');
  });

  it('cancellation during a step runs cleanup and reports CANCELLED', async () => {
    let dispatchStarted = false;
    const h = harness({
      dispatch: async () => {
        dispatchStarted = true;
        const ctx = Context.current();
        for (;;) {
          ctx.heartbeat();
          await ctx.sleep(100); // throws CancelledFailure once cancellation is delivered
        }
      },
    });
    const error = await withWorker(h, async (tq) => {
      const handle = await start(tq, snapshot([{ id: 'a' }, { id: 'b' }]));
      await until(() => dispatchStarted);
      await handle.cancel();
      return handle.result().then(() => null, (err: unknown) => err);
    });
    expect(error).toBeInstanceOf(WorkflowFailedError);
    expect((error as WorkflowFailedError).cause).toBeInstanceOf(CancelledFailure);
    expect(h.calls.slice(-2)).toEqual(['cancelPendingApprovals', 'markCancelled']);
    expect(h.calls).not.toContain('dispatchStep:b');
    expect(h.calls).not.toContain('completeExecution');
  });

  it('cancellation while waiting for approval runs cleanup', async () => {
    const h = harness();
    const error = await withWorker(h, async (tq) => {
      const handle = await start(tq, snapshot([{ id: 'deploy', approval: true }]));
      await h.approvalRequested('deploy');
      await handle.cancel();
      return handle.result().then(() => null, (err: unknown) => err);
    });
    expect(error).toBeInstanceOf(WorkflowFailedError);
    expect((error as WorkflowFailedError).cause).toBeInstanceOf(CancelledFailure);
    expect(h.calls.slice(-2)).toEqual(['cancelPendingApprovals', 'markCancelled']);
    expect(h.calls.filter((c) => c.startsWith('dispatchStep'))).toEqual([]);
  });

  it('finishes as CANCELLED when Execution is already CANCELLING before Temporal cancel arrives', async () => {
    const h = harness({
      markRunning: () => Promise.reject(ApplicationFailure.nonRetryable('Execution is being cancelled', 'EXECUTION_CANCELLING')),
    });
    const result = await withWorker(h, async (tq) => (await start(tq, snapshot([{ id: 'a' }]))).result());
    expect(result).toEqual({ status: 'CANCELLED' });
    expect(h.calls).toEqual(['prepareExecution', 'markRunning', 'cancelPendingApprovals', 'markCancelled']);
  });

  it('replays deterministically from history', async () => {
    const h = harness();
    const history = await withWorker(h, async (tq) => {
      const handle = await start(tq, snapshot([{ id: 'prep' }, { id: 'deploy', approval: true }]));
      const approvalId = await h.approvalRequested('deploy');
      await handle.signal(APPROVAL_DECISION_SIGNAL, decision('deploy', approvalId, 'APPROVED'));
      await handle.result();
      return handle.fetchHistory();
    });
    await expect(Worker.runReplayHistory({ workflowBundle: bundle }, history)).resolves.toBeUndefined();
  });
});

describe('interpreter versioning (patched)', () => {
  it('replays an approval-timeout history recorded before the L4 patch (expireApproval returned nothing)', async () => {
    const json = readFileSync(resolve(__dirname, 'fixtures/interpreter-approval-timeout-pre-l4.history.json'), 'utf8');
    await expect(Worker.runReplayHistory({ workflowBundle: bundle }, historyFromJSON(JSON.parse(json)))).resolves.toBeUndefined();
  });

  it('replays a history that took the committed-decision-wins path', async () => {
    const h = harness({ expiryStatus: 'APPROVED' });
    committed.set('approval-deploy', 'APPROVED');
    const history = await withWorker(h, async (tq) => {
      const handle = await start(tq, snapshot([{ id: 'deploy', approval: true }], 2));
      await handle.result();
      return handle.fetchHistory();
    });
    await expect(Worker.runReplayHistory({ workflowBundle: bundle }, history)).resolves.toBeUndefined();
  });
});

describe('TemporalClientGateway (against the ephemeral test server)', () => {
  const gatewayFor = (address: string, enabled = 'true'): TemporalClientGateway =>
    new TemporalClientGateway(
      loadConfig({ DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused', TEMPORAL_ADDRESS: address, TEMPORAL_ENABLED: enabled }),
    );

  it('starts idempotently, signals the approval decision and reports a polling worker', async () => {
    const gateway = gatewayFor(env.address);
    const h = harness();
    const snap = snapshot([{ id: 'deploy', approval: true }]);
    try {
      const health = await withWorker(
        h,
        async () => {
          const first = await gateway.startExecution(snap);
          const second = await gateway.startExecution(snap); // retried start: same workflow, no error
          expect(first).toEqual({ temporalWorkflowId: temporalWorkflowIdFor(snap.executionId) });
          expect(second).toEqual(first);
          const approvalId = await h.approvalRequested('deploy');
          const checks = await gateway.checkHealth();
          await gateway.signalApprovalDecision(snap.executionId, decision('deploy', approvalId, 'APPROVED'));
          await env.client.workflow.getHandle(first.temporalWorkflowId).result();
          return checks;
        },
        CONTROL_PLANE_TASK_QUEUE,
      );
      expect(health.map((c) => [c.name, c.status])).toEqual([
        ['temporal', 'up'],
        ['control-plane-worker', 'up'],
      ]);
      expect(h.calls).toContain('completeExecution');
      // Starting a finished execution again is a no-op, never a second run.
      await expect(gateway.startExecution(snap)).resolves.toEqual({ temporalWorkflowId: temporalWorkflowIdFor(snap.executionId) });
      // Signalling / cancelling an unknown execution is a 409, not a crash.
      await expect(gateway.cancelExecution(randomUUID())).rejects.toMatchObject({ statusCode: 409, code: 'EXECUTION_NOT_ACTIVE' });
      // L4.3: a late signal to the closed workflow is reported the same way, never as an outage.
      const late = await gateway.signalApprovalDecision(snap.executionId, decision('deploy', 'late', 'APPROVED')).catch((e: unknown) => e);
      expect(late).toMatchObject({ statusCode: 409, code: 'EXECUTION_NOT_ACTIVE' });
      expect(classifySignalError(late)).toBe('WORKFLOW_UNAVAILABLE');
    } finally {
      await gateway.onApplicationShutdown();
    }
  });

  it('a signal for a workflow that never existed is WORKFLOW_UNAVAILABLE, not an outage (L4.3)', async () => {
    const gateway = gatewayFor(env.address);
    try {
      const error = await gateway.signalApprovalDecision(randomUUID(), decision('deploy', 'missing', 'APPROVED')).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AppError);
      expect(error).toMatchObject({ statusCode: 409, code: 'EXECUTION_NOT_ACTIVE' });
      expect(classifySignalError(error)).toBe('WORKFLOW_UNAVAILABLE');
      // Temporal details stay inside the adapter.
      expect((error as Error).message).toBe('The execution is not running in the orchestration engine.');
    } finally {
      await gateway.onApplicationShutdown();
    }
  });

  it('describeWorkflow reports the real lifecycle: running, terminated, completed, not_found (ADR-023)', async () => {
    const gateway = gatewayFor(env.address);
    const lost = snapshot([{ id: 'deploy', approval: true }]);
    const finished = snapshot([{ id: 'deploy', approval: true }]);
    try {
      const h1 = harness();
      const first = await withWorker(
        h1,
        async () => {
          await gateway.startExecution(lost);
          await h1.approvalRequested('deploy');
          const running = await gateway.describeWorkflow(lost.executionId);
          // Lost while waiting for approval, e.g. `temporal workflow terminate` by an operator.
          await env.client.workflow.getHandle(temporalWorkflowIdFor(lost.executionId)).terminate('L4.4 test');
          return { running, terminated: await gateway.describeWorkflow(lost.executionId) };
        },
        CONTROL_PLANE_TASK_QUEUE,
      );
      const h2 = harness();
      const completed = await withWorker(
        h2,
        async () => {
          await gateway.startExecution(finished);
          const approvalId = await h2.approvalRequested('deploy');
          await gateway.signalApprovalDecision(finished.executionId, decision('deploy', approvalId, 'APPROVED'));
          await env.client.workflow.getHandle(temporalWorkflowIdFor(finished.executionId)).result();
          return gateway.describeWorkflow(finished.executionId);
        },
        CONTROL_PLANE_TASK_QUEUE,
      );
      expect({ ...first, completed }).toEqual({ running: 'running', terminated: 'terminated', completed: 'completed' });
      // A terminated interpreter recorded nothing after its last activity: no terminal state was reported.
      expect(h1.calls).not.toContain('completeExecution');
      expect(await gateway.describeWorkflow(randomUUID())).toBe('not_found');
    } finally {
      await gateway.onApplicationShutdown();
    }
  });

  it('describeWorkflow is uncertain (503), never not_found, when Temporal cannot be reached', async () => {
    const unreachable = gatewayFor('127.0.0.1:1');
    await expect(unreachable.describeWorkflow(randomUUID())).rejects.toMatchObject({ statusCode: 503, code: 'TEMPORAL_UNAVAILABLE' });
  }, 30_000);

  it('cancelExecution requests cancellation; the interpreter cleans up', async () => {
    const gateway = gatewayFor(env.address);
    const h = harness();
    const snap = snapshot([{ id: 'deploy', approval: true }]);
    try {
      const error = await withWorker(
        h,
        async () => {
          await gateway.startExecution(snap);
          await h.approvalRequested('deploy');
          await gateway.cancelExecution(snap.executionId);
          return env.client.workflow.getHandle(temporalWorkflowIdFor(snap.executionId)).result().then(() => null, (e: unknown) => e);
        },
        CONTROL_PLANE_TASK_QUEUE,
      );
      expect(error).toBeInstanceOf(WorkflowFailedError);
      expect(h.calls.slice(-2)).toEqual(['cancelPendingApprovals', 'markCancelled']);
      // ADR-023: an intentional cancel is reported as `cancelled`, which reconciliation finishes as CANCELLED.
      expect(await gateway.describeWorkflow(snap.executionId)).toBe('cancelled');
    } finally {
      await gateway.onApplicationShutdown();
    }
  });

  it('answers 503 TEMPORAL_UNAVAILABLE when Temporal is unreachable or disabled', async () => {
    const unreachable = gatewayFor('127.0.0.1:1');
    const error = await unreachable.startExecution(snapshot([{ id: 'a' }])).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ statusCode: 503, code: 'TEMPORAL_UNAVAILABLE' });
    expect((await unreachable.checkHealth()).map((c) => [c.name, c.status])).toEqual([
      ['temporal', 'down'],
      ['control-plane-worker', 'unknown'],
    ]);

    const disabled = gatewayFor(env.address, 'false');
    expect(disabled.enabled).toBe(false);
    await expect(disabled.signalApprovalDecision(randomUUID(), decision('a', 'b', 'APPROVED'))).rejects.toMatchObject({
      statusCode: 503,
      code: 'TEMPORAL_UNAVAILABLE',
    });
    expect((await disabled.checkHealth()).every((c) => c.status === 'unknown')).toBe(true);
  }, 30_000);
});
