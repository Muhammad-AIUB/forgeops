import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { ApplicationFailure, CancelledFailure } from '@temporalio/activity';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../common/errors/app-error';
import { z } from 'zod';
import {
  DISPATCH_PROTOCOL_VERSION,
  MAX_JOB_INPUT_BYTES,
  REGISTRY_VERSION,
  WORKER_RUNTIME_AUDIENCE,
  canonicalJson,
  findActivity,
  type JobPayload,
  type ResultPayload,
  type SignedJob,
} from '@forgeops/contracts';
import type { ApprovalsService } from '../../modules/approvals/approvals.service';
import type { AuditService } from '../../modules/audit/audit.service';
import type { ExecutionControlService } from '../../modules/execution/execution-control.service';
import type { ExecutionService } from '../../modules/execution/execution.service';
import { ControlPlaneActivities, type DispatchContext } from '../activities/control-plane.activities';
import type { DispatchStepInput } from '../activities/activity-types';
import type { DispatchKeyStore } from './dispatch-keys';
import { InvalidResultError, JobInputTooLargeError, buildJobPayload, hashJob, signJob, verifyResult } from './job-envelope';
import { WorkerRuntimeTransportError, type WorkerRuntimeClient, type WorkerRuntimeResponse } from './worker-runtime.client';

const controlPlane = generateKeyPairSync('ed25519');
const workerRuntime = generateKeyPairSync('ed25519');
const forger = generateKeyPairSync('ed25519');

const checksum = findActivity('core.checksum', 1)!;

function job(overrides: Partial<JobPayload> = {}): JobPayload {
  return {
    ...buildJobPayload({
      executionId: randomUUID(),
      stepId: 'hash-it',
      attempt: 1,
      activityType: 'core.checksum',
      activityVersion: 1,
      registryVersion: REGISTRY_VERSION,
      input: { text: 'hello' },
      now: Date.now(),
    }),
    ...overrides,
  };
}

function resultFor(j: JobPayload, overrides: Partial<ResultPayload> = {}): ResultPayload {
  return {
    protocolVersion: DISPATCH_PROTOCOL_VERSION,
    jobId: j.jobId,
    executionId: j.executionId,
    stepId: j.stepId,
    attempt: j.attempt,
    jobHash: hashJob(j),
    outcome: 'succeeded',
    output: { algorithm: 'sha256', digest: 'a'.repeat(64) },
    logs: [],
    completedAt: Date.now(),
    ...overrides,
  };
}

function signResult(payload: unknown, key: KeyObject = workerRuntime.privateKey): { payload: unknown; signature: string } {
  return { payload, signature: sign(null, Buffer.from(canonicalJson(payload)), key).toString('base64') };
}

function checkOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof InvalidResultError) return err.check;
    throw err;
  }
  return 'valid';
}

describe('job envelope', () => {
  it('builds a 60 s, audience-bound job with a fresh jobId per try', () => {
    const a = job();
    const b = job();
    expect(a.jobId).not.toBe(b.jobId);
    expect(a.expiresAt - a.issuedAt).toBe(60_000);
    expect(a.audience).toBe(WORKER_RUNTIME_AUDIENCE);
  });

  it('signs canonical JSON verifiable with the Control Plane public key', async () => {
    const { verify } = await import('node:crypto');
    const signed: SignedJob = signJob(job(), controlPlane.privateKey);
    const ok = verify(null, Buffer.from(canonicalJson(signed.payload)), controlPlane.publicKey, Buffer.from(signed.signature, 'base64'));
    expect(ok).toBe(true);
  });

  it('rejects job input over 256 KB', () => {
    expect(() =>
      buildJobPayload({
        executionId: randomUUID(),
        stepId: 's',
        attempt: 1,
        activityType: 'core.checksum',
        activityVersion: 1,
        registryVersion: REGISTRY_VERSION,
        input: { text: 'x'.repeat(MAX_JOB_INPUT_BYTES) },
        now: Date.now(),
      }),
    ).toThrow(JobInputTooLargeError);
  });
});

describe('verifyResult (ADR-021 §4.5 order)', () => {
  const j = job();

  it('accepts a correctly signed, correlated, schema-valid result', () => {
    expect(checkOf(() => verifyResult(signResult(resultFor(j)), j, checksum, workerRuntime.publicKey))).toBe('valid');
  });

  it('1. rejects a forged signature (checked before anything else)', () => {
    const forged = signResult(resultFor(j, { jobId: randomUUID() }), forger.privateKey);
    expect(checkOf(() => verifyResult(forged, j, checksum, workerRuntime.publicKey))).toBe('signature');
    const tampered = { ...signResult(resultFor(j)), payload: resultFor(j, { outcome: 'failed' }) };
    expect(checkOf(() => verifyResult(tampered, j, checksum, workerRuntime.publicKey))).toBe('signature');
    expect(checkOf(() => verifyResult({ nope: true }, j, checksum, workerRuntime.publicKey))).toBe('envelope');
    expect(checkOf(() => verifyResult(undefined, j, checksum, workerRuntime.publicKey))).toBe('envelope');
  });

  it('2. rejects wrong correlation fields and a wrong jobHash', () => {
    for (const bad of [{ jobId: randomUUID() }, { executionId: randomUUID() }, { stepId: 'other' }, { attempt: 2 }]) {
      expect(checkOf(() => verifyResult(signResult(resultFor(j, bad)), j, checksum, workerRuntime.publicKey))).toBe('correlation');
    }
    expect(checkOf(() => verifyResult(signResult(resultFor(j, { jobHash: 'b'.repeat(64) })), j, checksum, workerRuntime.publicKey))).toBe(
      'job_hash',
    );
  });

  it('3. rejects an invalid outcome or failure category', () => {
    const bad = { ...resultFor(j), outcome: 'approved' };
    expect(checkOf(() => verifyResult(signResult(bad), j, checksum, workerRuntime.publicKey))).toBe('outcome');
    const noFailure = resultFor(j, { outcome: 'failed' });
    expect(checkOf(() => verifyResult(signResult(noFailure), j, checksum, workerRuntime.publicKey))).toBe('outcome');
    const badCategory = { ...resultFor(j, { outcome: 'failed' }), failure: { category: 'WHATEVER', message: 'x', retryable: true } };
    expect(checkOf(() => verifyResult(signResult(badCategory), j, checksum, workerRuntime.publicKey))).toBe('outcome');
  });

  it('4. rejects schema-invalid and oversized output', () => {
    const invalid = resultFor(j, { output: { algorithm: 'md5', digest: 'x' } });
    expect(checkOf(() => verifyResult(signResult(invalid), j, checksum, workerRuntime.publicKey))).toBe('output_schema');
    const permissive = { resultSchema: z.record(z.string(), z.unknown()) };
    const huge = resultFor(j, { output: { blob: 'x'.repeat(256 * 1024) } });
    expect(checkOf(() => verifyResult(signResult(huge), j, permissive, workerRuntime.publicKey))).toBe('output_size');
  });

  it('5. rejects control-data keys in output, at any depth', () => {
    const permissive = { resultSchema: z.record(z.string(), z.unknown()) };
    for (const output of [{ status: 'COMPLETED' }, { nested: { approved: true } }, { list: [{ nextStep: 'x' }] }]) {
      expect(checkOf(() => verifyResult(signResult(resultFor(j, { output })), j, permissive, workerRuntime.publicKey))).toBe(
        'forbidden_output_key',
      );
    }
  });
});

describe('ControlPlaneActivities.dispatchStep', () => {
  let execution: { recordStepResult: ReturnType<typeof vi.fn>; appendLog: ReturnType<typeof vi.fn> };
  let audit: { record: ReturnType<typeof vi.fn> };
  let respond: (j: SignedJob) => Promise<WorkerRuntimeResponse>;
  let sentJobs: SignedJob[];
  let activities: ControlPlaneActivities;

  const ctx = (temporalAttempt = 1): DispatchContext => ({
    temporalAttempt,
    heartbeat: () => undefined,
    cancellationSignal: new AbortController().signal,
  });

  const input = (overrides: Partial<DispatchStepInput> = {}): DispatchStepInput => ({
    executionId: randomUUID(),
    stepId: 'hash-it',
    attempt: 1,
    activityType: 'core.checksum',
    activityVersion: 1,
    inputs: { text: 'hello' },
    maximumAttempts: 3,
    ...overrides,
  });

  /** Answers like a genuine Worker Runtime, with optional tampering. */
  const genuine =
    (mutate: (r: ResultPayload) => unknown = (r) => r, key: KeyObject = workerRuntime.privateKey) =>
    (j: SignedJob): Promise<WorkerRuntimeResponse> =>
      Promise.resolve({ status: 200, body: signResult(mutate(resultFor(j.payload)), key) });

  beforeEach(() => {
    execution = {
      recordStepResult: vi.fn().mockResolvedValue({ applied: true, duplicate: null }),
      appendLog: vi.fn().mockResolvedValue(undefined),
    };
    audit = { record: vi.fn().mockResolvedValue(undefined) };
    sentJobs = [];
    respond = genuine();
    const keys = { get: () => ({ controlPlanePrivateKey: controlPlane.privateKey, workerRuntimePublicKeys: [workerRuntime.publicKey] }) };
    const client = {
      postJob: (j: SignedJob) => {
        sentJobs.push(j);
        return respond(j);
      },
    };
    activities = new ControlPlaneActivities(
      execution as unknown as ExecutionControlService,
      {} as ApprovalsService,
      audit as unknown as AuditService,
      keys as unknown as DispatchKeyStore,
      client as unknown as WorkerRuntimeClient,
      {} as ExecutionService,
    );
  });

  async function failureOf(p: Promise<unknown>): Promise<ApplicationFailure> {
    try {
      await p;
    } catch (err) {
      expect(err).toBeInstanceOf(ApplicationFailure);
      return err as ApplicationFailure;
    }
    throw new Error('expected failure');
  }

  it('records a verified succeeded result once, keyed by the logical attempt', async () => {
    const i = input();
    await expect(activities.dispatchStep(i, ctx(2))).resolves.toEqual({ outcome: 'succeeded', duplicate: null });
    expect(execution.recordStepResult).toHaveBeenCalledTimes(1);
    expect(execution.recordStepResult.mock.calls[0]![0]).toMatchObject({ executionId: i.executionId, stepId: 'hash-it', attempt: 1, outcome: 'succeeded' });
    // The job is signed by the Control Plane key and carries the logical attempt, not Temporal's.
    expect(sentJobs[0]!.payload.attempt).toBe(1);
  });

  it('uses a new jobId for every try of the same logical attempt', async () => {
    const i = input();
    await activities.dispatchStep(i, ctx(1));
    await activities.dispatchStep(i, ctx(2));
    expect(sentJobs[0]!.payload.jobId).not.toBe(sentJobs[1]!.payload.jobId);
    expect(sentJobs[1]!.payload.attempt).toBe(1);
  });

  const invalidCases: Array<[string, () => (j: SignedJob) => Promise<WorkerRuntimeResponse>, string]> = [
    ['forged signature', () => genuine((r) => r, forger.privateKey), 'signature'],
    ['wrong correlation', () => genuine((r) => ({ ...r, stepId: 'other' })), 'correlation'],
    ['wrong jobHash', () => genuine((r) => ({ ...r, jobHash: 'c'.repeat(64) })), 'job_hash'],
    ['schema-invalid output', () => genuine((r) => ({ ...r, output: { algorithm: 'sha256', digest: 'nope' } })), 'output_schema'],
    ['forbidden key in output', () => genuine((r) => ({ ...r, output: { algorithm: 'sha256', digest: 'a'.repeat(64), status: 'COMPLETED' } })), 'output_schema'],
    ['non-JSON body', () => () => Promise.resolve({ status: 200, body: undefined }), 'envelope'],
    ['oversized response', () => () => Promise.reject(new WorkerRuntimeTransportError('too_large')), 'output_size'],
  ];

  it.each(invalidCases)('%s → non-retryable INVALID_RESULT, audited, not recorded', async (_name, make, check) => {
    respond = make();
    const i = input();
    const failure = await failureOf(activities.dispatchStep(i, ctx()));
    expect(failure.type).toBe('INVALID_RESULT');
    expect(failure.nonRetryable).toBe(true);
    expect(execution.recordStepResult).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record.mock.calls[0]![0]).toMatchObject({
      action: 'dispatch.invalid_result',
      severity: 'security',
      targetId: i.executionId,
      metadata: { check },
    });
  });

  it('keeps the security event: an audit write failure makes the try retryable', async () => {
    respond = genuine((r) => r, forger.privateKey);
    audit.record.mockRejectedValueOnce(new Error('db down'));
    const failure = await failureOf(activities.dispatchStep(input(), ctx()));
    expect(failure.nonRetryable).toBe(false);
    expect(execution.recordStepResult).not.toHaveBeenCalled();
  });

  it.each([
    ['unreachable', () => Promise.reject(new WorkerRuntimeTransportError('unreachable'))],
    ['timeout', () => Promise.reject(new WorkerRuntimeTransportError('timeout'))],
    ['HTTP 503', () => Promise.resolve({ status: 503, body: { error: 'BUSY' } })],
    ['HTTP 500', () => Promise.resolve({ status: 500, body: { error: 'INTERNAL_ERROR' } })],
    // Restart fence (security assessment F-02): a job issued before the runtime started is retried with a new jobId.
    ['HTTP 503 restart fence', () => Promise.resolve({ status: 503, body: { error: 'JOB_PREDATES_RUNTIME' } })],
  ])('%s → retryable INFRASTRUCTURE, nothing recorded', async (_name, make) => {
    respond = make as () => Promise<WorkerRuntimeResponse>;
    const failure = await failureOf(activities.dispatchStep(input(), ctx()));
    expect(failure.type).toBe('INFRASTRUCTURE');
    expect(failure.nonRetryable).toBe(false);
    expect(execution.recordStepResult).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('a job rejected with 4xx is a permanent failure (sanitised code)', async () => {
    respond = () => Promise.resolve({ status: 403, body: { error: 'ACTIVITY_NOT_ALLOWED' } });
    const failure = await failureOf(activities.dispatchStep(input(), ctx()));
    expect(failure.type).toBe('PERMANENT');
    expect(failure.nonRetryable).toBe(true);
    expect(failure.message).toContain('ACTIVITY_NOT_ALLOWED');
  });

  it('invalid step input fails permanently without dispatching', async () => {
    const failure = await failureOf(activities.dispatchStep(input({ inputs: { text: '' } }), ctx()));
    expect(failure.type).toBe('PERMANENT');
    expect(failure.nonRetryable).toBe(true);
    expect(sentJobs).toHaveLength(0);
  });

  it('an unavailable activity fails permanently without dispatching', async () => {
    const failure = await failureOf(
      activities.dispatchStep(input({ activityType: 'http.check-url', inputs: { url: 'https://example.com' } }), ctx()),
    );
    expect(failure.type).toBe('PERMANENT');
    expect(sentJobs).toHaveLength(0);
  });

  const failedOutcome = (retryable: boolean) =>
    genuine((r) => {
      const { output: _output, ...rest } = r;
      return { ...rest, outcome: 'failed', failure: { category: retryable ? 'TRANSIENT' : 'PERMANENT', message: 'boom', retryable } };
    });

  it('a retryable failed outcome with tries left is NOT recorded and is retried', async () => {
    respond = failedOutcome(true);
    const failure = await failureOf(activities.dispatchStep(input({ maximumAttempts: 3 }), ctx(1)));
    expect(failure.nonRetryable).toBe(false);
    expect(failure.type).toBe('TRANSIENT');
    expect(execution.recordStepResult).not.toHaveBeenCalled();
    expect(execution.appendLog).toHaveBeenCalledTimes(1);
  });

  it('a retryable failed outcome on the last try is recorded as the final result', async () => {
    respond = failedOutcome(true);
    const failure = await failureOf(activities.dispatchStep(input({ maximumAttempts: 3 }), ctx(3)));
    expect(failure.nonRetryable).toBe(true);
    expect(execution.recordStepResult).toHaveBeenCalledTimes(1);
    expect(execution.recordStepResult.mock.calls[0]![0]).toMatchObject({ outcome: 'failed', failure: { category: 'TRANSIENT', message: 'boom' } });
  });

  it('a non-retryable failed outcome is recorded and ends the step', async () => {
    respond = failedOutcome(false);
    const failure = await failureOf(activities.dispatchStep(input(), ctx(1)));
    expect(failure.nonRetryable).toBe(true);
    expect(failure.type).toBe('PERMANENT');
    expect(execution.recordStepResult).toHaveBeenCalledTimes(1);
  });

  it('a recording infrastructure error is retryable and does not leak details', async () => {
    execution.recordStepResult.mockRejectedValueOnce(new Error('connection to postgres://user:secret@db failed'));
    const failure = await failureOf(activities.dispatchStep(input(), ctx()));
    expect(failure.nonRetryable).toBe(false);
    expect(failure.message).not.toContain('secret');
  });

  describe('Worker Runtime restart and retry limits (C-1)', () => {
    // core.checksum: Registry maximumAttempts 3 (runLimit). A plan made by dispatchPlanFor gives Temporal 6 tries.
    const T = 6;
    const notConnected = () => Promise.reject(new WorkerRuntimeTransportError('not_connected'));
    const fenced = () => Promise.resolve({ status: 503, body: { error: 'JOB_PREDATES_RUNTIME' } });
    const logLines = () => execution.appendLog.mock.calls.map((c) => c[3] as string);

    it('dispatch while the runtime restarts (no connection) is retryable, records nothing and says the job was not run', async () => {
      respond = notConnected;
      const failure = await failureOf(activities.dispatchStep(input({ maximumAttempts: T }), ctx(1)));
      expect(failure).toMatchObject({ type: 'INFRASTRUCTURE', nonRetryable: false });
      expect(failure.message).toBe('Worker Runtime not ready (no connection)');
      expect(execution.recordStepResult).not.toHaveBeenCalled();
      expect(logLines()).toEqual(['Try 1 of up to 6: Worker Runtime not ready (no connection); the job was not run; retrying']);
    });

    it('a job refused by the restart fence is retryable and the next try gets a new jobId', async () => {
      respond = fenced;
      const failure = await failureOf(activities.dispatchStep(input({ maximumAttempts: T }), ctx(1)));
      expect(failure).toMatchObject({ type: 'INFRASTRUCTURE', nonRetryable: false });
      expect(logLines()[0]).toContain('Worker Runtime not ready (503 JOB_PREDATES_RUNTIME); the job was not run');
      respond = genuine();
      await expect(activities.dispatchStep(input({ maximumAttempts: T }), ctx(2))).resolves.toMatchObject({ outcome: 'succeeded' });
      expect(sentJobs[0]!.payload.jobId).not.toBe(sentJobs[1]!.payload.jobId);
    });

    it('"not ready" keeps retrying beyond the Registry limit, up to the plan tries', async () => {
      respond = notConnected;
      for (const tryNo of [3, 4, 5]) {
        const failure = await failureOf(activities.dispatchStep(input({ maximumAttempts: T }), ctx(tryNo)));
        expect(failure.nonRetryable).toBe(false);
      }
      // Every log line names Temporal's real try number.
      expect(logLines().map((l) => l.split(':')[0])).toEqual(['Try 3 of up to 6', 'Try 4 of up to 6', 'Try 5 of up to 6']);
    });

    it('a success after "not ready" tries is recorded exactly once', async () => {
      respond = genuine();
      const i = input({ maximumAttempts: T });
      await expect(activities.dispatchStep(i, ctx(5))).resolves.toEqual({ outcome: 'succeeded', duplicate: null });
      expect(execution.recordStepResult).toHaveBeenCalledTimes(1);
      expect(execution.recordStepResult.mock.calls[0]![0]).toMatchObject({ executionId: i.executionId, attempt: 1, outcome: 'succeeded' });
    });

    it('"not ready" on the last try ends the step with a clear non-retryable failure', async () => {
      respond = fenced;
      const failure = await failureOf(activities.dispatchStep(input({ maximumAttempts: T }), ctx(T)));
      expect(failure).toMatchObject({ type: 'INFRASTRUCTURE', nonRetryable: true });
      expect(failure.message).toBe('Worker Runtime not ready (503 JOB_PREDATES_RUNTIME) on try 6 of 6; no tries left');
      expect(execution.recordStepResult).not.toHaveBeenCalled();
      expect(execution.appendLog).not.toHaveBeenCalled();
    });

    it('a plan recorded before C-1 (Temporal tries = Registry limit) keeps its old limit', async () => {
      respond = notConnected;
      const failure = await failureOf(activities.dispatchStep(input({ maximumAttempts: 3 }), ctx(3)));
      expect(failure).toMatchObject({ type: 'INFRASTRUCTURE', nonRetryable: true });
      expect(failure.message).toContain('on try 3 of 3');
    });

    it.each([
      ['timeout', () => Promise.reject(new WorkerRuntimeTransportError('timeout'))],
      ['broken connection', () => Promise.reject(new WorkerRuntimeTransportError('unreachable'))],
      ['HTTP 500', () => Promise.resolve({ status: 500, body: { error: 'INTERNAL_ERROR' } })],
    ])('%s (the job may have run) is retried only below the Registry limit', async (_name, make) => {
      respond = make as () => Promise<WorkerRuntimeResponse>;
      const retried = await failureOf(activities.dispatchStep(input({ maximumAttempts: T }), ctx(2)));
      expect(retried).toMatchObject({ type: 'INFRASTRUCTURE', nonRetryable: false });
      expect(logLines()[0]).toMatch(/^Try 2 failed: .*; the job may have run; retrying \(up to try 3\)$/);
      const final = await failureOf(activities.dispatchStep(input({ maximumAttempts: T }), ctx(3)));
      expect(final).toMatchObject({ type: 'INFRASTRUCTURE', nonRetryable: true });
      expect(final.message).toContain('not retried beyond try 3');
      expect(execution.recordStepResult).not.toHaveBeenCalled();
    });

    it('the Registry limit is never above the plan tries', async () => {
      respond = () => Promise.reject(new WorkerRuntimeTransportError('timeout'));
      const final = await failureOf(activities.dispatchStep(input({ maximumAttempts: 2 }), ctx(2)));
      expect(final.nonRetryable).toBe(true);
    });

    it('a retryable failed outcome becomes final at the Registry limit, not at the plan tries', async () => {
      respond = failedOutcome(true);
      const final = await failureOf(activities.dispatchStep(input({ maximumAttempts: T }), ctx(3)));
      expect(final).toMatchObject({ type: 'TRANSIENT', nonRetryable: true });
      expect(execution.recordStepResult).toHaveBeenCalledTimes(1);
      expect(execution.recordStepResult.mock.calls[0]![0]).toMatchObject({ outcome: 'failed' });
    });

    it.each([
      ['invalid signature / key mismatch (job direction)', 401, 'INVALID_SIGNATURE'],
      ['expired job', 403, 'JOB_EXPIRED'],
      ['job not yet valid', 403, 'JOB_NOT_YET_VALID'],
      ['invalid envelope', 400, 'INVALID_ENVELOPE'],
      ['unsupported protocol', 400, 'UNSUPPORTED_PROTOCOL'],
      ['registry version mismatch', 409, 'REGISTRY_VERSION_MISMATCH'],
    ])('%s is permanent on the first try, even with tries left', async (_name, status, code) => {
      respond = () => Promise.resolve({ status, body: { error: code } });
      const failure = await failureOf(activities.dispatchStep(input({ maximumAttempts: T }), ctx(1)));
      expect(failure).toMatchObject({ type: 'PERMANENT', nonRetryable: true });
      expect(failure.message).toBe(`Worker Runtime rejected the job (${status} ${code})`);
      expect(execution.appendLog).not.toHaveBeenCalled();
      expect(execution.recordStepResult).not.toHaveBeenCalled();
    });

    it('a result signed with an untrusted key (key mismatch, result direction) is INVALID_RESULT, never retried', async () => {
      respond = genuine((r) => r, forger.privateKey);
      const failure = await failureOf(activities.dispatchStep(input({ maximumAttempts: T }), ctx(1)));
      expect(failure).toMatchObject({ type: 'INVALID_RESULT', nonRetryable: true });
      expect(execution.recordStepResult).not.toHaveBeenCalled();
    });

    it('a cancelled dispatch is reported as cancellation, not as a retryable failure', async () => {
      respond = () => Promise.reject(new WorkerRuntimeTransportError('aborted'));
      await expect(activities.dispatchStep(input({ maximumAttempts: T }), ctx(1))).rejects.toBeInstanceOf(CancelledFailure);
      expect(execution.appendLog).not.toHaveBeenCalled();
    });

    it('a cancel that arrives while logging the retry (execution CANCELLING) stops the retries', async () => {
      respond = notConnected;
      execution.appendLog.mockRejectedValueOnce(AppError.conflict('INVALID_STATE_TRANSITION', 'cancelling'));
      const executions = { getStatus: vi.fn().mockResolvedValue('CANCELLING') };
      Object.assign(activities, { executions });
      const failure = await failureOf(activities.dispatchStep(input({ maximumAttempts: T }), ctx(1)));
      expect(failure).toMatchObject({ type: 'EXECUTION_CANCELLING', nonRetryable: true });
    });
  });
});
