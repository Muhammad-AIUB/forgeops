/**
 * ADR-021 security suite for the untrusted Worker Runtime (docs/security/ADR-021-SECURITY-ASSESSMENT.md).
 * Finding ids (F-xx) refer to that document.
 */
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JOB_TTL_SECONDS, REGISTRY_VERSION, WORKER_RUNTIME_AUDIENCE, canonicalJson, type JobPayload, type SignedJob } from '@forgeops/contracts';
import { ConfigError, forbiddenEnvironmentNames, keyId, loadConfig, scrubEnvironment } from './config';
import { CLOCK_SKEW_MS, JobProcessor, JobRejection } from './job-processor';
import { InstanceLockError, acquireInstanceLock } from './instance-lock';
import { checkProcessRestrictions } from './sandbox';
import { MAX_BODY_BYTES, MAX_CONNECTIONS, createWorkerRuntimeServer } from './server';

const controlPlane = generateKeyPairSync('ed25519');
const previousControlPlane = generateKeyPairSync('ed25519');
const workerRuntime = generateKeyPairSync('ed25519');
const attacker = generateKeyPairSync('ed25519');

function payload(issuedAt: number, overrides: Partial<JobPayload> = {}): JobPayload {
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
    issuedAt,
    expiresAt: issuedAt + JOB_TTL_SECONDS * 1000,
    audience: WORKER_RUNTIME_AUDIENCE,
    ...overrides,
  };
}

function signed(p: unknown, key: KeyObject = controlPlane.privateKey): SignedJob {
  return { payload: p as JobPayload, signature: sign(null, Buffer.from(canonicalJson(p)), key).toString('base64') };
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof JobRejection) return err.code;
    throw err;
  }
  return 'ACCEPTED';
}

describe('F-01 canonical signature coverage', () => {
  it('rejects a signed job whose input gained a __proto__ key in transit', () => {
    const t = Date.now();
    const processor = new JobProcessor({ controlPlanePublicKey: controlPlane.publicKey, workerRuntimePrivateKey: workerRuntime.privateKey, startedAt: t - 60_000, now: () => t });
    const job = signed(payload(t));
    const tamperedJson = JSON.stringify(job).replace('"input":{', '"input":{"__proto__":{"injected":true},');
    expect(codeOf(() => processor.authorize(JSON.parse(tamperedJson)))).toBe('INVALID_SIGNATURE');
  });
});

describe('F-02 restart fence: replay protection survives a process restart', () => {
  it('a job accepted by one process is refused by its restarted successor, without persistent state', () => {
    let clock = 1_800_000_000_000;
    const now = (): number => clock;
    const first = new JobProcessor({ controlPlanePublicKey: controlPlane.publicKey, workerRuntimePrivateKey: workerRuntime.privateKey, startedAt: clock - 60_000, now });
    const job = signed(payload(clock));
    expect(codeOf(() => first.authorize(job))).toBe('ACCEPTED');
    expect(codeOf(() => first.authorize(job))).toBe('JOB_REPLAYED');

    // The process restarts 2 s later: its replay cache is empty, but the job predates it.
    clock += 2_000;
    const restarted = new JobProcessor({ controlPlanePublicKey: controlPlane.publicKey, workerRuntimePrivateKey: workerRuntime.privateKey, startedAt: clock, now });
    expect(codeOf(() => restarted.authorize(job))).toBe('JOB_PREDATES_RUNTIME');
  });

  it('refuses jobs issued up to CLOCK_SKEW_MS after start (Control Plane clock ahead) and accepts later ones', () => {
    const startedAt = 1_800_000_000_000;
    const clock = startedAt + 3 * CLOCK_SKEW_MS;
    const processor = new JobProcessor({ controlPlanePublicKey: controlPlane.publicKey, workerRuntimePrivateKey: workerRuntime.privateKey, startedAt, now: () => clock });
    expect(processor.notIssuedBefore).toBe(startedAt + CLOCK_SKEW_MS);
    expect(codeOf(() => processor.authorize(signed(payload(startedAt + CLOCK_SKEW_MS))))).toBe('JOB_PREDATES_RUNTIME');
    expect(codeOf(() => processor.authorize(signed(payload(startedAt + CLOCK_SKEW_MS + 1))))).toBe('ACCEPTED');
  });

  it('answers 503 so the Control Plane Worker treats the refusal as transient and retries with a new jobId', () => {
    const t = 1_800_000_000_000;
    const processor = new JobProcessor({ controlPlanePublicKey: controlPlane.publicKey, workerRuntimePrivateKey: workerRuntime.privateKey, startedAt: t, now: () => t });
    try {
      processor.authorize(signed(payload(t - 1)));
      expect.fail('expected a rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(JobRejection);
      expect((err as JobRejection).status).toBe(503);
    }
  });
});

describe('F-06 key rotation', () => {
  const t = 1_800_000_000_000;
  const rotating = (): JobProcessor =>
    new JobProcessor({
      controlPlanePublicKey: [controlPlane.publicKey, previousControlPlane.publicKey],
      workerRuntimePrivateKey: workerRuntime.privateKey,
      startedAt: t - 60_000,
      now: () => t,
    });

  it('accepts jobs signed by the active or the previous Control Plane key', () => {
    const processor = rotating();
    expect(codeOf(() => processor.authorize(signed(payload(t))))).toBe('ACCEPTED');
    expect(codeOf(() => processor.authorize(signed(payload(t), previousControlPlane.privateKey)))).toBe('ACCEPTED');
  });

  it('rejects any other key, and a revoked previous key once it is removed', () => {
    expect(codeOf(() => rotating().authorize(signed(payload(t), attacker.privateKey)))).toBe('INVALID_SIGNATURE');
    const revoked = new JobProcessor({ controlPlanePublicKey: controlPlane.publicKey, workerRuntimePrivateKey: workerRuntime.privateKey, startedAt: t - 60_000, now: () => t });
    expect(codeOf(() => revoked.authorize(signed(payload(t), previousControlPlane.privateKey)))).toBe('INVALID_SIGNATURE');
  });

  it('refuses more than one previous key and an empty key list', () => {
    const make = (keys: KeyObject[]) => () =>
      new JobProcessor({ controlPlanePublicKey: keys, workerRuntimePrivateKey: workerRuntime.privateKey });
    expect(make([controlPlane.publicKey, previousControlPlane.publicKey, attacker.publicKey])).toThrow();
    expect(make([])).toThrow();
  });
});

describe('F-03, F-05, F-07 configuration fails closed', () => {
  let dir: string;
  let paths: { cpPub: string; cpPrevPub: string; wrPriv: string; wrPub: string; garbage: string; rsaPub: string };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'forgeops-wr-config-'));
    const write = (name: string, content: string): string => {
      const p = join(dir, name);
      writeFileSync(p, content);
      return p;
    };
    paths = {
      cpPub: write('cp.pub.pem', controlPlane.publicKey.export({ type: 'spki', format: 'pem' }).toString()),
      cpPrevPub: write('cp-prev.pub.pem', previousControlPlane.publicKey.export({ type: 'spki', format: 'pem' }).toString()),
      wrPriv: write('wr.pem', workerRuntime.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
      wrPub: write('wr.pub.pem', workerRuntime.publicKey.export({ type: 'spki', format: 'pem' }).toString()),
      garbage: write('garbage.pem', 'not-a-key SECRET-MATERIAL-123'),
      rsaPub: write(
        'rsa.pub.pem',
        generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      ),
    };
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const valid = (): NodeJS.ProcessEnv => ({ CONTROL_PLANE_PUBLIC_KEY_PATH: paths.cpPub, WORKER_RUNTIME_PRIVATE_KEY_PATH: paths.wrPriv });

  it('loads a valid configuration and reports non-secret key ids', () => {
    const config = loadConfig({ ...valid(), CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH: paths.cpPrevPub });
    expect(config.controlPlanePublicKeys).toHaveLength(2);
    expect(config.keyIds.controlPlane).toEqual([keyId(controlPlane.publicKey), keyId(previousControlPlane.publicKey)]);
    expect(config.keyIds.workerRuntime).toMatch(/^[a-f0-9]{16}$/);
    expect(config.host).toBe('127.0.0.1');
  });

  it.each([
    ['DATABASE_URL', 'postgres://u:secret@db/forgeops'],
    ['TEMPORAL_API_KEY', 'secret'],
    ['TEMPORAL_ADDRESS', 'ns.tmprl.cloud:7233'],
    ['DISPATCH_PRIVATE_KEY_PATH', '/keys/cp.pem'],
    ['PGPASSWORD', 'secret'],
    ['BOOTSTRAP_OWNER_PASSWORD', 'secret'],
    ['database_url', 'postgres://lowercase'],
  ])('refuses to start when %s is in the environment, naming it without its value', (name, value) => {
    let message = '';
    try {
      loadConfig({ ...valid(), [name]: value });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(name);
    expect(message).not.toContain(value);
  });

  it('does not treat unrelated variables as credentials', () => {
    expect(forbiddenEnvironmentNames({ PATH: '/bin', PG_POOL_MAX_CONNS: '4', HOME: '/home/x', NODE_ENV: 'production' })).toEqual([]);
  });

  it('requires explicit key paths in production (no local-development default)', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', WORKER_RUNTIME_PRIVATE_KEY_PATH: paths.wrPriv })).toThrow(
      /CONTROL_PLANE_PUBLIC_KEY_PATH is required in production/,
    );
    expect(() => loadConfig({ NODE_ENV: 'production', CONTROL_PLANE_PUBLIC_KEY_PATH: paths.cpPub })).toThrow(
      /WORKER_RUNTIME_PRIVATE_KEY_PATH is required in production/,
    );
    expect(loadConfig({ ...valid(), NODE_ENV: 'production' }).mode).toBe('production');
  });

  it.each(['4100abc', '0x10', '1e3', '', '70000', '0', ' 4100'])('rejects WORKER_RUNTIME_PORT=%j', (port) => {
    expect(() => loadConfig({ ...valid(), WORKER_RUNTIME_PORT: port })).toThrow(/WORKER_RUNTIME_PORT/);
  });

  it('rejects an unknown NODE_ENV and empty key settings', () => {
    expect(() => loadConfig({ ...valid(), NODE_ENV: 'prod' })).toThrow(/NODE_ENV/);
    expect(() => loadConfig({ ...valid(), CONTROL_PLANE_PUBLIC_KEY_PATH: '' })).toThrow(/CONTROL_PLANE_PUBLIC_KEY_PATH/);
    expect(() => loadConfig({ ...valid(), CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH: ' ' })).toThrow(/CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH/);
  });

  it('rejects unreadable, malformed and non-Ed25519 keys without echoing file content', () => {
    expect(() => loadConfig({ ...valid(), CONTROL_PLANE_PUBLIC_KEY_PATH: join(dir, 'missing.pem') })).toThrow(ConfigError);
    let message = '';
    try {
      loadConfig({ ...valid(), CONTROL_PLANE_PUBLIC_KEY_PATH: paths.garbage });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/not a valid public key/);
    expect(message).not.toContain('SECRET-MATERIAL');
    expect(() => loadConfig({ ...valid(), CONTROL_PLANE_PUBLIC_KEY_PATH: paths.rsaPub })).toThrow(/not an Ed25519 key/);
  });

  it('refuses one key pair for both directions (F-07) and a previous key equal to the active one', () => {
    expect(() => loadConfig({ ...valid(), CONTROL_PLANE_PUBLIC_KEY_PATH: paths.wrPub })).toThrow(/must differ/);
    expect(() => loadConfig({ ...valid(), CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH: paths.wrPub })).toThrow(/must differ/);
    expect(() => loadConfig({ ...valid(), CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH: paths.cpPub })).toThrow(/different key/);
  });

  it('scrubs every variable the runtime does not need from the process environment', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/bin', NODE_ENV: 'production', HOME: '/home/x', GITHUB_TOKEN: 'ghs_secret', WORKER_RUNTIME_PRIVATE_KEY_PATH: '/k' };
    expect(scrubEnvironment(env)).toBe(3);
    expect(env).toEqual({ PATH: '/bin', NODE_ENV: 'production' });
  });
});

describe('F-04 process restriction check', () => {
  it('requires the permission model with writes, child processes, workers, add-ons and WASI denied', () => {
    expect(checkProcessRestrictions(undefined)).toEqual({ ok: false, missing: ['permission model not enabled'] });
    expect(checkProcessRestrictions({ has: () => false })).toEqual({ ok: true, missing: [] });
    expect(checkProcessRestrictions({ has: (scope) => scope === 'child' })).toEqual({ ok: false, missing: ['child allowed'] });
    // `--allow-fs-read=*` or an open inspector is not the restricted mode (security re-review).
    expect(checkProcessRestrictions({ has: (scope) => scope === 'fs.read' })).toEqual({ ok: false, missing: ['fs.read allowed'] });
    expect(checkProcessRestrictions({ has: (scope) => scope === 'inspector' })).toEqual({ ok: false, missing: ['inspector allowed'] });
    expect(
      checkProcessRestrictions({
        has: () => {
          throw new Error('unknown scope');
        },
      }).ok,
    ).toBe(false);
  });
});

describe('activity allowlist stays credential-free (static guard)', () => {
  // Comments are removed first: the file's own header lists these rules in prose.
  const source = readFileSync(join(__dirname, 'activities', 'index.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  it.each([
    ['child_process', /child_process/],
    ['file system', /from ['"](node:)?fs(\/promises)?['"]/],
    ['network modules', /from ['"](node:)?(net|http|https|http2|dgram|tls|dns)['"]/],
    ['fetch', /\bfetch\s*\(/],
    ['environment reads', /process\.env/],
    ['dynamic code', /\beval\s*\(|new Function\s*\(/],
    ['worker threads', /worker_threads/],
    ['vm', /from ['"](node:)?vm['"]/],
  ])('activities do not use %s', (_name, pattern) => {
    expect(source).not.toMatch(pattern);
  });
});

describe('HTTP server hardening', () => {
  let server: Server;
  let port: number;
  let base: string;
  const t = Date.now();

  beforeAll(async () => {
    server = createWorkerRuntimeServer(
      new JobProcessor({ controlPlanePublicKey: controlPlane.publicKey, workerRuntimePrivateKey: workerRuntime.privateKey, startedAt: t - 60_000 }),
      () => undefined,
      { bodyTimeoutMs: 300 },
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('runs a job at most once when the same signed job arrives concurrently', async () => {
    const body = JSON.stringify(signed(payload(Date.now())));
    const send = (): Promise<number> =>
      fetch(`${base}/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }).then((r) => r.status);
    const statuses = await Promise.all(Array.from({ length: 8 }, send));
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(7);
  });

  it('answers 408 and closes the connection when the body does not arrive in time (F-08)', async () => {
    const response = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write('POST /jobs HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"pay');
      });
      let data = '';
      socket.on('data', (chunk) => (data += chunk.toString('utf8')));
      socket.on('close', () => resolve(data));
      socket.on('error', reject);
      socket.setTimeout(5_000, () => socket.destroy(new Error('server never answered')));
    });
    expect(response).toMatch(/^HTTP\/1\.1 408/);
    expect(response).toContain('BODY_TIMEOUT');
  });

  it('returns stable error codes without stack traces, paths or input echoes', async () => {
    const marker = 'SENSITIVE-INPUT-MARKER';
    const res = await fetch(`${base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signed(payload(Date.now(), { input: { text: marker, extra: 1 } }), attacker.privateKey)),
    });
    const text = await res.text();
    expect(res.status).toBe(401);
    expect(text).toBe('{"error":"INVALID_SIGNATURE"}');
    expect(text).not.toContain(marker);
  });

  /** Sends raw bytes and resolves with everything the server wrote before closing (or after `waitMs`). */
  function raw(bytes: string | Buffer, waitMs = 3_000): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => socket.write(bytes));
      let data = '';
      socket.on('data', (chunk) => (data += chunk.toString('utf8')));
      socket.on('close', () => resolve(data));
      socket.on('error', (err: NodeJS.ErrnoException) => (err.code === 'ECONNRESET' ? resolve(data) : reject(err)));
      socket.setTimeout(waitMs, () => {
        socket.destroy();
        resolve(data);
      });
    });
  }

  const CRLF = '\r\n';
  const request = (...lines: string[]): string => lines.join(CRLF);

  it('survives a client that disconnects in the middle of the body and keeps serving (F-08)', async () => {
    await new Promise<void>((resolve) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write(request('POST /jobs HTTP/1.1', 'Host: x', 'Content-Type: application/json', 'Content-Length: 500', '', '{"payl'));
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 50);
      });
    });
    // Past the body timeout: the pending read must settle without an unhandled rejection (Vitest fails the run on one).
    await new Promise((r) => setTimeout(r, 500));
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });

  it('rejects a malformed Content-Length before the handler runs', async () => {
    const response = await raw(request('POST /jobs HTTP/1.1', 'Host: x', 'Content-Type: application/json', 'Content-Length: abc', '', '{}'));
    expect(response).toMatch(/^HTTP\/1\.1 400/);
  });

  it('rejects an oversized chunked body with 413 (no Content-Length to trust)', async () => {
    const chunk = 'a'.repeat(64 * 1024);
    const count = Math.ceil(MAX_BODY_BYTES / chunk.length) + 1;
    const body = Array.from({ length: count }, () => `${chunk.length.toString(16)}${CRLF}${chunk}${CRLF}`).join('') + `0${CRLF}${CRLF}`;
    const response = await raw(request('POST /jobs HTTP/1.1', 'Host: x', 'Content-Type: application/json', 'Transfer-Encoding: chunked', '', body));
    expect(response).toMatch(/^HTTP\/1\.1 413/);
    expect(response).toContain('PAYLOAD_TOO_LARGE');
  });

  it(`refuses sockets beyond ${MAX_CONNECTIONS} open connections`, async () => {
    expect(server.maxConnections).toBe(MAX_CONNECTIONS);
    const open: Socket[] = [];
    try {
      for (let i = 0; i < MAX_CONNECTIONS; i += 1) {
        open.push(
          await new Promise<Socket>((resolve) => {
            const s = connect(port, '127.0.0.1', () => resolve(s));
          }),
        );
      }
      // Give the server time to register every accepted socket.
      await new Promise((r) => setTimeout(r, 200));
      const extra = await raw(request('GET /healthz HTTP/1.1', 'Host: x', '', ''), 2_000);
      expect(extra).not.toContain('200 OK');
    } finally {
      for (const s of open) s.destroy();
    }
    await new Promise((r) => setTimeout(r, 200));
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });
});

describe('single-instance lock (R-03)', () => {
  async function freePort(): Promise<number> {
    const probe = createNetServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    return port;
  }

  it('lets one holder at a time take the lock and releases it for the next start', async () => {
    const port = await freePort();
    const first = await acquireInstanceLock(port);
    await expect(acquireInstanceLock(port)).rejects.toBeInstanceOf(InstanceLockError);
    await expect(acquireInstanceLock(port)).rejects.toThrow(/Only one Worker Runtime instance is supported/);
    await first.release();
    const second = await acquireInstanceLock(port);
    await second.release();
  });

  it('is race-free: of several concurrent starts exactly one wins', async () => {
    const port = await freePort();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => acquireInstanceLock(port)));
    const won = results.filter((r): r is PromiseFulfilledResult<{ release(): Promise<void> }> => r.status === 'fulfilled');
    expect(won).toHaveLength(1);
    await won[0]!.value.release();
  });
});
