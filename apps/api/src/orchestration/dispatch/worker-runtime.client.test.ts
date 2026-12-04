import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { REGISTRY_VERSION } from '@forgeops/contracts';
import { buildJobPayload, signJob } from './job-envelope';
import { WorkerRuntimeClient, WorkerRuntimeTransportError, isNotConnectedError } from './worker-runtime.client';

/**
 * C-1: the client must tell "no connection was established" (the job cannot have run) apart from failures
 * after the request may have reached the Worker Runtime. Real sockets, real fetch (Node.js / undici errors).
 */
const controlPlane = generateKeyPairSync('ed25519');
const signed = () =>
  signJob(
    buildJobPayload({
      executionId: randomUUID(),
      stepId: 's',
      attempt: 1,
      activityType: 'core.checksum',
      activityVersion: 1,
      registryVersion: REGISTRY_VERSION,
      input: { text: 'hello' },
      now: Date.now(),
    }),
    controlPlane.privateKey,
  );

const servers: Array<Server | TcpServer> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

async function listen(server: Server | TcpServer): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A port that nothing listens on (bound, then released). */
async function closedPort(): Promise<number> {
  const probe = createTcpServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function reasonOf(url: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<string> {
  const client = new WorkerRuntimeClient({ WORKER_RUNTIME_URL: url } as never);
  try {
    await client.postJob(signed(), { timeoutMs: options.timeoutMs ?? 5_000, ...(options.signal ? { signal: options.signal } : {}) });
  } catch (err) {
    expect(err).toBeInstanceOf(WorkerRuntimeTransportError);
    return (err as WorkerRuntimeTransportError).reason;
  }
  return 'answered';
}

describe('WorkerRuntimeClient transport classification (C-1)', () => {
  it('connection refused (runtime restarting) → not_connected', async () => {
    expect(await reasonOf(`http://127.0.0.1:${await closedPort()}`)).toBe('not_connected');
  });

  it('refused on every address of a name (localhost: IPv6 and IPv4) → not_connected', async () => {
    expect(await reasonOf(`http://localhost:${await closedPort()}`)).toBe('not_connected');
  });

  it('a connection dropped after the request was received → unreachable (the job may have run)', async () => {
    const url = await listen(createTcpServer((socket) => socket.once('data', () => socket.destroy())));
    expect(await reasonOf(url)).toBe('unreachable');
  });

  it('a redirect is refused and counted as "may have run", never as not_connected', async () => {
    const url = await listen(
      createHttpServer((req, res) => {
        req.resume();
        res.writeHead(307, { location: 'http://127.0.0.1:9/collect' }).end();
      }),
    );
    expect(await reasonOf(url)).toBe('unreachable');
  });

  it('no answer before the deadline → timeout', async () => {
    const url = await listen(createHttpServer((req) => req.resume()));
    expect(await reasonOf(url, { timeoutMs: 200 })).toBe('timeout');
  });

  it('activity cancellation → aborted', async () => {
    const url = await listen(createHttpServer((req) => req.resume()));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    expect(await reasonOf(url, { signal: controller.signal })).toBe('aborted');
  });

  it('isNotConnectedError reads only the error code', () => {
    const withCause = (code: unknown) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code }) });
    expect(isNotConnectedError(withCause('ECONNREFUSED'))).toBe(true);
    expect(isNotConnectedError(withCause('ENOTFOUND'))).toBe(true);
    expect(isNotConnectedError(withCause('UND_ERR_CONNECT_TIMEOUT'))).toBe(true);
    expect(isNotConnectedError(withCause('ECONNRESET'))).toBe(false);
    expect(isNotConnectedError(withCause('UND_ERR_SOCKET'))).toBe(false);
    expect(isNotConnectedError(withCause(undefined))).toBe(false);
    expect(isNotConnectedError(new TypeError('fetch failed'))).toBe(false);
    expect(isNotConnectedError('ECONNREFUSED')).toBe(false);
  });
});
