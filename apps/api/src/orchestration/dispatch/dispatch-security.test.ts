/**
 * ADR-021 security suite for the trusted Control Plane side of dispatch
 * (docs/security/ADR-021-SECURITY-ASSESSMENT.md; F-xx ids refer to that document).
 */
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DISPATCH_PROTOCOL_VERSION,
  REGISTRY_VERSION,
  canonicalJson,
  findActivity,
  type JobPayload,
  type ResultPayload,
} from '@forgeops/contracts';
import { loadConfig } from '../../common/config/config';
import { DispatchKeyError, dispatchKeyId, loadDispatchKeys } from './dispatch-keys';
import { InvalidResultError, buildJobPayload, hashJob, signJob, verifyResult } from './job-envelope';
import { WorkerRuntimeClient, WorkerRuntimeTransportError } from './worker-runtime.client';

const controlPlane = generateKeyPairSync('ed25519');
const workerRuntime = generateKeyPairSync('ed25519');
const previousWorkerRuntime = generateKeyPairSync('ed25519');
const forger = generateKeyPairSync('ed25519');
const checksum = findActivity('core.checksum', 1)!;

function job(): JobPayload {
  return buildJobPayload({
    executionId: randomUUID(),
    stepId: 'hash-it',
    attempt: 1,
    activityType: 'core.checksum',
    activityVersion: 1,
    registryVersion: REGISTRY_VERSION,
    input: { text: 'hello' },
    now: Date.now(),
  });
}

function result(j: JobPayload): ResultPayload {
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
  };
}

function signResult(p: ResultPayload, key: KeyObject = workerRuntime.privateKey): { payload: ResultPayload; signature: string } {
  return { payload: p, signature: sign(null, Buffer.from(canonicalJson(p)), key).toString('base64') };
}

function checkOf(fn: () => unknown): string {
  try {
    fn();
    return 'valid';
  } catch (err) {
    if (err instanceof InvalidResultError) return err.check;
    throw err;
  }
}

describe('F-01 result signature covers every received key', () => {
  it('rejects a genuine result whose output gained a __proto__ key in transit', () => {
    const j = job();
    const tampered = JSON.parse(
      JSON.stringify(signResult(result(j))).replace('"output":{', '"output":{"__proto__":{"status":"COMPLETED"},'),
    ) as unknown;
    expect(checkOf(() => verifyResult(tampered, j, checksum, workerRuntime.publicKey))).toBe('signature');
  });
});

describe('F-06 Worker Runtime key rotation', () => {
  const keys = [workerRuntime.publicKey, previousWorkerRuntime.publicKey];

  it('accepts results signed by the active or the previous Worker Runtime key', () => {
    const j = job();
    expect(checkOf(() => verifyResult(signResult(result(j)), j, checksum, keys))).toBe('valid');
    expect(checkOf(() => verifyResult(signResult(result(j), previousWorkerRuntime.privateKey), j, checksum, keys))).toBe('valid');
  });

  it('rejects any other key, a removed (revoked) previous key, and an empty key list', () => {
    const j = job();
    expect(checkOf(() => verifyResult(signResult(result(j), forger.privateKey), j, checksum, keys))).toBe('signature');
    expect(checkOf(() => verifyResult(signResult(result(j), previousWorkerRuntime.privateKey), j, checksum, [workerRuntime.publicKey]))).toBe(
      'signature',
    );
    expect(checkOf(() => verifyResult(signResult(result(j)), j, checksum, []))).toBe('signature');
  });

  it('rejects a result signed with the Control Plane key (no cross-direction signatures)', () => {
    const j = job();
    expect(checkOf(() => verifyResult(signResult(result(j), controlPlane.privateKey), j, checksum, keys))).toBe('signature');
  });
});

describe('F-03, F-07 dispatch keys fail closed', () => {
  let dir: string;
  const p = { cpPriv: '', cpPub: '', wrPub: '', wrPrevPub: '', garbage: '', rsaPriv: '' };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgeops-dispatch-keys-'));
    const write = (name: string, content: string | Buffer): string => {
      const path = join(dir, name);
      writeFileSync(path, content);
      return path;
    };
    p.cpPriv = write('cp.pem', controlPlane.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    p.cpPub = write('cp.pub.pem', controlPlane.publicKey.export({ type: 'spki', format: 'pem' }));
    p.wrPub = write('wr.pub.pem', workerRuntime.publicKey.export({ type: 'spki', format: 'pem' }));
    p.wrPrevPub = write('wr-prev.pub.pem', previousWorkerRuntime.publicKey.export({ type: 'spki', format: 'pem' }));
    p.garbage = write('garbage.pem', 'SECRET-MATERIAL-XYZ');
    p.rsaPriv = write('rsa.pem', generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const config = (overrides: Record<string, string | undefined> = {}) => ({
    NODE_ENV: 'production' as const,
    DISPATCH_PRIVATE_KEY_PATH: p.cpPriv,
    WORKER_RUNTIME_PUBLIC_KEY_PATH: p.wrPub,
    WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH: undefined,
    ...overrides,
  });

  it('loads explicit keys and reports non-secret key ids', () => {
    const keys = loadDispatchKeys(config({ WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH: p.wrPrevPub }));
    expect(keys.workerRuntimePublicKeys).toHaveLength(2);
    expect(keys.keyIds.controlPlane).toBe(dispatchKeyId(controlPlane.publicKey));
    expect(keys.keyIds.workerRuntime).toEqual([dispatchKeyId(workerRuntime.publicKey), dispatchKeyId(previousWorkerRuntime.publicKey)]);
  });

  it('requires explicit key paths in production (no local-development default)', () => {
    expect(() => loadDispatchKeys(config({ DISPATCH_PRIVATE_KEY_PATH: undefined }))).toThrow(/DISPATCH_PRIVATE_KEY_PATH is required in production/);
    expect(() => loadDispatchKeys(config({ WORKER_RUNTIME_PUBLIC_KEY_PATH: undefined }))).toThrow(
      /WORKER_RUNTIME_PUBLIC_KEY_PATH is required in production/,
    );
  });

  it('outside production an unset path falls back to the development location (and still fails closed if absent)', () => {
    const dev = { ...config({ DISPATCH_PRIVATE_KEY_PATH: undefined }), NODE_ENV: 'development' as const };
    try {
      loadDispatchKeys(dev);
    } catch (err) {
      // Only acceptable failure: the development key file is not present on this machine.
      expect((err as Error).message).toMatch(/Cannot read the private key configured by DISPATCH_PRIVATE_KEY_PATH|must differ/);
    }
  });

  it('rejects unreadable, malformed and non-Ed25519 keys without echoing file content', () => {
    expect(() => loadDispatchKeys(config({ DISPATCH_PRIVATE_KEY_PATH: join(dir, 'missing.pem') }))).toThrow(DispatchKeyError);
    let message = '';
    try {
      loadDispatchKeys(config({ WORKER_RUNTIME_PUBLIC_KEY_PATH: p.garbage }));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/not a valid public key/);
    expect(message).not.toContain('SECRET-MATERIAL');
    expect(() => loadDispatchKeys(config({ DISPATCH_PRIVATE_KEY_PATH: p.rsaPriv }))).toThrow(/not Ed25519/);
  });

  it('refuses one key pair for both directions and a previous key equal to the active one', () => {
    expect(() => loadDispatchKeys(config({ WORKER_RUNTIME_PUBLIC_KEY_PATH: p.cpPub }))).toThrow(/must differ/);
    expect(() => loadDispatchKeys(config({ WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH: p.cpPub }))).toThrow(/must differ/);
    expect(() => loadDispatchKeys(config({ WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH: p.wrPub }))).toThrow(/different key/);
  });
});

describe('F-09 production transport configuration', () => {
  const base = { DATABASE_URL: 'postgres://user:pass@db.invalid:5432/forgeops', NODE_ENV: 'production', COOKIE_SECURE: 'true' };

  it('requires https for a non-loopback Worker Runtime in production', () => {
    expect(() => loadConfig({ ...base, WORKER_RUNTIME_URL: 'http://worker-runtime.internal:4100' })).toThrow(/WORKER_RUNTIME_URL/);
    expect(loadConfig({ ...base, WORKER_RUNTIME_URL: 'https://worker-runtime.internal' }).WORKER_RUNTIME_URL).toBe('https://worker-runtime.internal');
    expect(loadConfig({ ...base, WORKER_RUNTIME_URL: 'http://127.0.0.1:4100' }).WORKER_RUNTIME_URL).toBe('http://127.0.0.1:4100');
  });

  it('allows plain http off loopback only outside production', () => {
    expect(loadConfig({ ...base, NODE_ENV: 'development', COOKIE_SECURE: 'false', WORKER_RUNTIME_URL: 'http://runtime.local:4100' }).WORKER_RUNTIME_URL).toBe(
      'http://runtime.local:4100',
    );
  });

  it('rejects non-http schemes in every mode', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'development', COOKIE_SECURE: 'false', WORKER_RUNTIME_URL: 'file:///etc/passwd' })).toThrow(
      /WORKER_RUNTIME_URL/,
    );
  });

  it('rejects credentials in the Worker Runtime URL in every mode', () => {
    expect(() => loadConfig({ ...base, WORKER_RUNTIME_URL: 'https://user:pass@worker-runtime.internal' })).toThrow(/WORKER_RUNTIME_URL/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'development', COOKIE_SECURE: 'false', WORKER_RUNTIME_URL: 'http://user@127.0.0.1:4100' })).toThrow(
      /WORKER_RUNTIME_URL/,
    );
  });

  it('refuses to start in production with TLS certificate verification disabled, without echoing values', () => {
    let message = '';
    try {
      loadConfig({ ...base, WORKER_RUNTIME_URL: 'https://worker-runtime.internal', NODE_TLS_REJECT_UNAUTHORIZED: '0' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/NODE_TLS_REJECT_UNAUTHORIZED/);
    expect(message).not.toContain('pass@');
    // Outside production it is the developer's choice (e.g. a local self-signed proxy).
    expect(() => loadConfig({ ...base, NODE_ENV: 'development', COOKIE_SECURE: 'false', NODE_TLS_REJECT_UNAUTHORIZED: '0' })).not.toThrow();
  });

  it('accepts a production configuration without dispatch key paths (the API never dispatches)', () => {
    const config = loadConfig(base);
    expect(config.DISPATCH_PRIVATE_KEY_PATH).toBeUndefined();
    expect(config.WORKER_RUNTIME_PUBLIC_KEY_PATH).toBeUndefined();
  });
});

describe('F-09 redirects cannot forward a signed job to another origin', () => {
  let runtime: Server;
  let elsewhere: Server;
  let elsewhereHits = 0;
  const listen = async (server: Server): Promise<string> => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  let runtimeUrl: string;

  beforeAll(async () => {
    elsewhere = createServer((req, res) => {
      elsewhereHits += 1;
      req.resume();
      res.end('{}');
    });
    const target = await listen(elsewhere);
    // A (compromised or impersonated) Worker Runtime answering with a 307, which keeps method and body.
    runtime = createServer((req, res) => {
      req.resume();
      res.writeHead(307, { location: `${target}/collect` }).end();
    });
    runtimeUrl = await listen(runtime);
  });
  afterAll(async () => {
    await new Promise((resolve) => runtime.close(resolve));
    await new Promise((resolve) => elsewhere.close(resolve));
  });

  it('fails the dispatch as a transport error and never contacts the redirect target', async () => {
    const client = new WorkerRuntimeClient({ WORKER_RUNTIME_URL: runtimeUrl } as never);
    const signed = signJob(job(), controlPlane.privateKey);
    await expect(client.postJob(signed, { timeoutMs: 5_000 })).rejects.toBeInstanceOf(WorkerRuntimeTransportError);
    expect(elsewhereHits).toBe(0);
  });
});
