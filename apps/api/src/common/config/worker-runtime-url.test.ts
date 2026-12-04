import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { startControlPlaneWorker } from '../../orchestration/worker/start-control-plane-worker';
import { loadConfig } from './config';

/**
 * C-2: WORKER_RUNTIME_URL validation must fail with a controlled configuration error that names the setting
 * and never carries its value (credentials, query, fragment), not a raw TypeError from `new URL()`.
 */
const SECRETS = ['secret-password', 'private-token', 'db-secret', 'admin'];
const dev = { DATABASE_URL: 'postgres://user:db-secret@db.invalid:5432/forgeops', NODE_ENV: 'development' };
const prod = { ...dev, NODE_ENV: 'production', COOKIE_SECURE: 'true' };

/** Everything Node.js could print for this error: message, stack and every own property, nested. */
function everythingPrintable(err: unknown): string {
  const e = err as Error;
  const props = Object.getOwnPropertyNames(e).map((k) => `${k}=${inspect((e as unknown as Record<string, unknown>)[k], { depth: 5 })}`);
  return [inspect(err, { depth: 5, showHidden: true }), String(e.stack), e.message, ...props].join('\n');
}

function errorOf(env: Record<string, string>): Error {
  try {
    loadConfig(env);
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected loadConfig to fail');
}

function expectSafeRefusal(env: Record<string, string>): void {
  const err = errorOf(env);
  expect(err).not.toBeInstanceOf(TypeError);
  expect(err.constructor).toBe(Error);
  expect(err.message).toBe('Invalid configuration: WORKER_RUNTIME_URL');
  const printable = everythingPrintable(err);
  for (const secret of SECRETS) expect(printable).not.toContain(secret);
  expect(printable).not.toContain('input');
}

describe('WORKER_RUNTIME_URL validation (C-2)', () => {
  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['relative / not a URL', 'runtime secret-password private-token'],
    ['malformed host with credentials and query', 'https://admin:secret-password@runtime internal:4100/?token=private-token'],
    ['malformed IPv6 with query', 'http://[::1:4100/?token=private-token'],
    ['invalid port', 'http://127.0.0.1:99999/?token=private-token'],
  ])('%s → controlled error naming only the setting', (_name, value) => {
    expectSafeRefusal({ ...dev, WORKER_RUNTIME_URL: value });
  });

  it.each([
    ['file scheme', 'file:///C:/secret-password'],
    ['ftp scheme', 'ftp://runtime.internal/private-token'],
    ['javascript scheme', 'javascript:alert("private-token")'],
  ])('invalid protocol (%s) is refused without echoing the value', (_name, value) => {
    expectSafeRefusal({ ...dev, WORKER_RUNTIME_URL: value });
  });

  it.each([
    ['username and password', 'https://admin:secret-password@runtime.internal'],
    ['username only', 'http://admin@127.0.0.1:4100'],
    ['password only', 'http://:secret-password@127.0.0.1:4100'],
  ])('credentials in the URL (%s) are refused in every mode', (_name, value) => {
    expectSafeRefusal({ ...dev, WORKER_RUNTIME_URL: value });
    expectSafeRefusal({ ...prod, WORKER_RUNTIME_URL: value.replace('http://', 'https://') });
  });

  it.each([
    ['sensitive query', 'https://runtime.internal/?token=private-token'],
    ['query on loopback', 'http://127.0.0.1:4100/?api_key=private-token'],
    ['fragment', 'https://runtime.internal/#private-token'],
  ])('a %s is refused (it would be silently dropped by the client)', (_name, value) => {
    expectSafeRefusal({ ...dev, WORKER_RUNTIME_URL: value });
    expectSafeRefusal({ ...prod, WORKER_RUNTIME_URL: value });
  });

  it('accepts plain http off loopback in development, and the default', () => {
    expect(loadConfig({ ...dev, WORKER_RUNTIME_URL: 'http://runtime.local:4100' }).WORKER_RUNTIME_URL).toBe('http://runtime.local:4100');
    expect(loadConfig(dev).WORKER_RUNTIME_URL).toBe('http://127.0.0.1:4100');
  });

  it('accepts https anywhere and http on loopback in production', () => {
    expect(loadConfig({ ...prod, WORKER_RUNTIME_URL: 'https://runtime.internal:8443' }).WORKER_RUNTIME_URL).toBe('https://runtime.internal:8443');
    expect(loadConfig({ ...prod, WORKER_RUNTIME_URL: 'http://127.0.0.1:4100' }).WORKER_RUNTIME_URL).toBe('http://127.0.0.1:4100');
    expect(loadConfig({ ...prod, WORKER_RUNTIME_URL: 'http://[::1]:4100' }).WORKER_RUNTIME_URL).toBe('http://[::1]:4100');
  });

  it('refuses plain http off loopback in production, naming only the setting', () => {
    expectSafeRefusal({ ...prod, WORKER_RUNTIME_URL: 'http://runtime.internal:4100' });
  });
});

describe('Control Plane Worker start-up error output (C-2)', () => {
  it('a malformed URL with secrets produces one sanitised line and exit code 1; the worker is not started', async () => {
    const report = vi.fn();
    const exit = vi.fn();
    const run = vi.fn();
    await startControlPlaneWorker({
      load: () => loadConfig({ ...prod, WORKER_RUNTIME_URL: 'https://admin:secret-password@runtime internal/?token=private-token#private-token' }),
      run,
      report,
      exit,
    });
    expect(run).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    expect(report).toHaveBeenCalledTimes(1);
    const line = report.mock.calls[0]![0] as string;
    expect(line).toBe('Control Plane Worker failed: Invalid configuration: WORKER_RUNTIME_URL');
    for (const secret of SECRETS) expect(line).not.toContain(secret);
  });

  it('even a raw error thrown while loading configuration is reported by message only, never by its properties', async () => {
    const report = vi.fn();
    const exit = vi.fn();
    const raw = Object.assign(new TypeError('Invalid URL'), { input: 'https://admin:secret-password@x/?token=private-token' });
    await startControlPlaneWorker({
      load: () => {
        throw raw;
      },
      run: vi.fn(),
      report,
      exit,
    });
    expect(exit).toHaveBeenCalledWith(1);
    expect(report.mock.calls[0]![0]).toBe('Control Plane Worker failed: Invalid URL');
  });

  it('a clean shutdown exits 0', async () => {
    const exit = vi.fn();
    await startControlPlaneWorker({ load: () => loadConfig(dev), run: () => Promise.resolve(), report: vi.fn(), exit });
    expect(exit).toHaveBeenCalledWith(0);
  });
});
