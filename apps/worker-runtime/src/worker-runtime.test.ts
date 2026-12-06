import { createHash, generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  JOB_TTL_SECONDS,
  REGISTRY_VERSION,
  WORKER_RUNTIME_AUDIENCE,
  canonicalJson,
  findActivity,
  signedResultSchema,
  type JobPayload,
  type SignedJob,
  type SignedResult,
} from '@forgeops/contracts';
import { JobProcessor, JobRejection, jobHash } from './job-processor';
import { MAX_BODY_BYTES, createWorkerRuntimeServer } from './server';

const controlPlane = generateKeyPairSync('ed25519');
const workerRuntime = generateKeyPairSync('ed25519');
const attacker = generateKeyPairSync('ed25519');

let clock = Date.now();
const now = (): number => clock;

function payload(overrides: Partial<JobPayload> = {}): JobPayload {
  return {
    protocolVersion: 1,
    jobId: randomUUID(),
    executionId: randomUUID(),
    stepId: 'step-one',
    attempt: 1,
    activityType: 'core.checksum',
    activityVersion: 1,
    registryVersion: REGISTRY_VERSION,
    input: { text: 'hello' },
    issuedAt: clock,
    expiresAt: clock + JOB_TTL_SECONDS * 1000,
    audience: WORKER_RUNTIME_AUDIENCE,
    ...overrides,
  };
}

function signJob(p: unknown, key: KeyObject = controlPlane.privateKey): SignedJob {
  return { payload: p as JobPayload, signature: sign(null, Buffer.from(canonicalJson(p)), key).toString('base64') };
}

function verifyResult(result: SignedResult): boolean {
  return verify(null, Buffer.from(canonicalJson(result.payload)), workerRuntime.publicKey, Buffer.from(result.signature, 'base64'));
}

function newProcessor(): JobProcessor {
  return new JobProcessor({ controlPlanePublicKey: controlPlane.publicKey, workerRuntimePrivateKey: workerRuntime.privateKey, now, startedAt: clock - 60_000 });
}

function rejectionCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof JobRejection) return err.code;
    throw err;
  }
  return 'ACCEPTED';
}

const signal = new AbortController().signal;

describe('JobProcessor authorization', () => {
  let processor: JobProcessor;
  beforeEach(() => {
    clock = Date.now();
    processor = newProcessor();
  });

  it('accepts a valid signed job', () => {
    expect(rejectionCode(() => processor.authorize(signJob(payload())))).toBe('ACCEPTED');
  });

  it('rejects a job signed with another key', () => {
    expect(rejectionCode(() => processor.authorize(signJob(payload(), attacker.privateKey)))).toBe('INVALID_SIGNATURE');
  });

  it('rejects a tampered payload', () => {
    const job = signJob(payload());
    const tampered = { ...job, payload: { ...job.payload, input: { text: 'other' } } };
    expect(rejectionCode(() => processor.authorize(tampered))).toBe('INVALID_SIGNATURE');
  });

  it('rejects a malformed or unsigned envelope', () => {
    expect(rejectionCode(() => processor.authorize({ payload: payload() }))).toBe('INVALID_ENVELOPE');
    expect(rejectionCode(() => processor.authorize('nope'))).toBe('INVALID_ENVELOPE');
    expect(rejectionCode(() => processor.authorize({ ...signJob(payload()), extra: 1 }))).toBe('INVALID_ENVELOPE');
    expect(rejectionCode(() => processor.authorize({ payload: payload(), signature: 'AAAA' }))).toBe('INVALID_SIGNATURE');
  });

  it('rejects a job for another audience', () => {
    expect(rejectionCode(() => processor.authorize(signJob({ ...payload(), audience: 'someone-else' })))).toBe('WRONG_AUDIENCE');
  });

  it('rejects an expired job, allowing 5 s of clock skew', () => {
    const p = payload();
    clock = p.expiresAt + 4_000;
    expect(rejectionCode(() => processor.authorize(signJob(p)))).toBe('ACCEPTED');
    const q = payload({ issuedAt: Date.now(), expiresAt: Date.now() + 1000 });
    clock = q.expiresAt + 5_001;
    expect(rejectionCode(() => processor.authorize(signJob(q)))).toBe('JOB_EXPIRED');
  });

  it('rejects a job issued in the future (not before)', () => {
    const p = payload({ issuedAt: clock + 10_000, expiresAt: clock + 20_000 });
    expect(rejectionCode(() => processor.authorize(signJob(p)))).toBe('JOB_NOT_YET_VALID');
  });

  it('rejects a validity window longer than the TTL', () => {
    const p = payload({ expiresAt: clock + JOB_TTL_SECONDS * 1000 + 1 });
    expect(rejectionCode(() => processor.authorize(signJob(p)))).toBe('INVALID_VALIDITY_WINDOW');
  });

  it('rejects a replayed jobId', () => {
    const job = signJob(payload());
    expect(rejectionCode(() => processor.authorize(job))).toBe('ACCEPTED');
    expect(rejectionCode(() => processor.authorize(job))).toBe('JOB_REPLAYED');
  });

  it('rejects activities outside the allowlist', () => {
    expect(rejectionCode(() => processor.authorize(signJob(payload({ activityType: 'shell.exec' }))))).toBe('ACTIVITY_NOT_ALLOWED');
    expect(rejectionCode(() => processor.authorize(signJob(payload({ activityVersion: 99 }))))).toBe('ACTIVITY_NOT_ALLOWED');
  });

  it('rejects the unavailable http.check-url activity', () => {
    const p = payload({ activityType: 'http.check-url', input: { url: 'https://example.com' } });
    expect(rejectionCode(() => processor.authorize(signJob(p)))).toBe('ACTIVITY_UNAVAILABLE');
  });

  it('rejects a Registry version mismatch', () => {
    expect(rejectionCode(() => processor.authorize(signJob(payload({ registryVersion: 'old' }))))).toBe('REGISTRY_VERSION_MISMATCH');
  });

  it('rejects input that fails the Registry input schema', () => {
    expect(rejectionCode(() => processor.authorize(signJob(payload({ input: { text: '' } }))))).toBe('INVALID_INPUT');
    expect(rejectionCode(() => processor.authorize(signJob(payload({ input: { text: 'x', cmd: 'rm -rf /' } }))))).toBe('INVALID_INPUT');
  });
});

describe('activities', () => {
  let processor: JobProcessor;
  beforeEach(() => {
    clock = Date.now();
    processor = newProcessor();
  });

  async function run(activityType: string, input: Record<string, unknown>): Promise<SignedResult> {
    const p = payload({ activityType, input });
    const result = await processor.process(signJob(p), signal);
    expect(signedResultSchema.safeParse(result).success).toBe(true);
    expect(verifyResult(result)).toBe(true);
    expect(result.payload.jobHash).toBe(createHash('sha256').update(canonicalJson(p)).digest('hex'));
    expect(result.payload.jobHash).toBe(jobHash(p));
    expect(result.payload).toMatchObject({ jobId: p.jobId, executionId: p.executionId, stepId: p.stepId, attempt: 1 });
    if (result.payload.output !== undefined) {
      expect(findActivity(activityType, 1)!.resultSchema.safeParse(result.payload.output).success).toBe(true);
    }
    return result;
  }

  it('core.log-message', async () => {
    const r = await run('core.log-message', { message: 'Starting', level: 'warn' });
    expect(r.payload.outcome).toBe('succeeded');
    expect(r.payload.output).toEqual({ logged: true, length: 8 });
    expect(r.payload.logs).toEqual([{ level: 'warn', message: 'Starting' }]);
  });

  it('core.wait waits the requested time', async () => {
    const started = Date.now();
    const r = await run('core.wait', { seconds: 1 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(950);
    expect(r.payload.output).toEqual({ waitedSeconds: 1 });
  });

  it('core.wait stops when the job is aborted', async () => {
    const abort = new AbortController();
    const pending = processor.process(signJob(payload({ activityType: 'core.wait', input: { seconds: 300 } })), abort.signal);
    abort.abort();
    const r = await pending;
    expect(r.payload.outcome).toBe('failed');
    expect(r.payload.failure?.category).toBe('CANCELLED');
  });

  it('core.checksum', async () => {
    const r = await run('core.checksum', { text: 'hello' });
    expect(r.payload.output).toEqual({
      algorithm: 'sha256',
      digest: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    });
  });

  it('core.validate-json succeeds and fails as expected', async () => {
    const ok = await run('core.validate-json', { document: '{"a":1,"b":2}', requiredKeys: 'a, b' });
    expect(ok.payload.outcome).toBe('succeeded');
    expect(ok.payload.output).toEqual({ valid: true, missingKeys: [] });

    const missing = await run('core.validate-json', { document: '{"a":1}', requiredKeys: 'a,b,c' });
    expect(missing.payload.outcome).toBe('failed');
    expect(missing.payload.output).toMatchObject({ valid: false, missingKeys: ['b', 'c'] });
    expect(missing.payload.failure).toMatchObject({ category: 'PERMANENT', retryable: false });

    const broken = await run('core.validate-json', { document: '{nope' });
    expect(broken.payload.outcome).toBe('failed');
    expect(broken.payload.output).toMatchObject({ valid: false, error: 'Document is not valid JSON' });
  });

  it('release.simulated-deploy is a labelled, deterministic simulation', async () => {
    const r = await run('release.simulated-deploy', { environment: 'staging', version: 'v1.2.3' });
    expect(r.payload.output).toMatchObject({ simulated: true, environment: 'staging', version: 'v1.2.3' });
    expect((r.payload.output as { deploymentRef: string }).deploymentRef).toMatch(/^sim-[a-f0-9]{16}$/);
    expect(r.payload.logs[0]?.message).toContain('SIMULATION ONLY');
  });

  it('a result signature does not verify after tampering', async () => {
    const r = await run('core.checksum', { text: 'abc' });
    const forged = { ...r, payload: { ...r.payload, outcome: 'failed' as const } };
    expect(verifyResult(forged)).toBe(false);
  });
});

describe('HTTP server', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    clock = Date.now();
    server = createWorkerRuntimeServer(
      new JobProcessor({ controlPlanePublicKey: controlPlane.publicKey, workerRuntimePrivateKey: workerRuntime.privateKey, startedAt: Date.now() - 60_000 }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const post = (body: string): Promise<Response> =>
    fetch(`${base}/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

  it('GET /healthz returns only status and registry version', async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', registryVersion: REGISTRY_VERSION });
  });

  it('POST /jobs returns a verifiable signed result', async () => {
    clock = Date.now();
    const res = await post(JSON.stringify(signJob(payload({ issuedAt: Date.now(), expiresAt: Date.now() + 60_000 }))));
    expect(res.status).toBe(200);
    const result = (await res.json()) as SignedResult;
    expect(result.payload.outcome).toBe('succeeded');
    expect(verifyResult(result)).toBe(true);
  });

  it('rejects a bad signature with a non-sensitive 401', async () => {
    const res = await post(JSON.stringify(signJob(payload({ issuedAt: Date.now(), expiresAt: Date.now() + 60_000 }), attacker.privateKey)));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'INVALID_SIGNATURE' });
  });

  it('rejects invalid JSON and oversized bodies', async () => {
    const bad = await post('{not json');
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'INVALID_JSON' });

    const big = await post(JSON.stringify({ payload: { pad: 'x'.repeat(MAX_BODY_BYTES) }, signature: 'x' }));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: 'PAYLOAD_TOO_LARGE' });
  });

  it('rejects unknown routes and methods', async () => {
    expect((await fetch(`${base}/jobs`)).status).toBe(405);
    expect((await fetch(`${base}/other`)).status).toBe(404);
    expect((await fetch(`${base}/jobs`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' })).status).toBe(415);
  });
});
