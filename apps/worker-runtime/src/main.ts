import { REGISTRY_VERSION } from '@forgeops/contracts';
import { ConfigError, loadConfig, scrubEnvironment } from './config';
import { CLOCK_SKEW_MS, JobProcessor } from './job-processor';
import { InstanceLockError, acquireInstanceLock } from './instance-lock';
import { createWorkerRuntimeServer } from './server';
import { checkProcessRestrictions } from './sandbox';

/**
 * Untrusted Worker Runtime entry point (ADR-021). Holds no database, Temporal or API credentials; only the
 * Control Plane public key(s) (to verify jobs) and its own result-signing private key.
 *
 * Start-up order:
 * 1. load and validate configuration (refuses control-plane credentials in the environment);
 * 2. delete every environment variable the runtime does not need, so activity code cannot read them;
 * 3. check the Node.js permission model restrictions (required in production, F-04);
 * 4. take the single-instance lock (replay protection is per process, R-03);
 * 5. wait out the restart fence before listening (F-02), then serve.
 */
async function main(): Promise<void> {
  const log = (msg: string): void => console.log(JSON.stringify({ time: new Date().toISOString(), msg }));
  const startedAt = Date.now();
  const config = loadConfig();
  const removed = scrubEnvironment(process.env);

  const restrictions = checkProcessRestrictions();
  if (!restrictions.ok) {
    if (config.mode === 'production') {
      throw new ConfigError(`Refusing to start in production without process restrictions (${restrictions.missing.join(', ')}).`);
    }
    log(`WARNING: running without process restrictions (${restrictions.missing.join(', ')}); use "npm run start" for the restricted mode`);
  }

  // Before the listen delay, so a second instance on this host fails at once instead of after ~10 s.
  await acquireInstanceLock();

  const processor = new JobProcessor({
    controlPlanePublicKey: config.controlPlanePublicKeys,
    workerRuntimePrivateKey: config.workerRuntimePrivateKey,
    startedAt,
  });
  const server = createWorkerRuntimeServer(processor, log);
  server.on('error', (err: NodeJS.ErrnoException) => {
    // e.g. EADDRINUSE: report the code only and stop (no stack trace, no half-started process).
    console.error(`Worker Runtime failed to listen on ${config.host}:${config.port} (${err.code ?? 'error'})`);
    process.exit(1);
  });

  // A job the Control Plane Worker issues after this delay can never fall inside the restart fence (its
  // issuedAt is at least startedAt + 2 × skew − skew on the Control Plane clock), so legitimate jobs are not
  // refused; jobs issued before start-up still are.
  const listenDelayMs = Math.max(0, startedAt + 2 * CLOCK_SKEW_MS - Date.now());
  log(
    `Worker Runtime starting (mode ${config.mode}, registry ${REGISTRY_VERSION}, control-plane keys ${config.keyIds.controlPlane.join(',')}, ` +
      `runtime key ${config.keyIds.workerRuntime}, restricted ${restrictions.ok}, ${removed} environment variable(s) removed); ` +
      `listening in ${listenDelayMs} ms`,
  );
  const timer = setTimeout(() => {
    server.listen(config.port, config.host, () => {
      log(`Worker Runtime listening on http://${config.host}:${config.port}`);
    });
  }, listenDelayMs);

  const stop = (signal: string): void => {
    log(`received ${signal}, shutting down`);
    clearTimeout(timer);
    server.close(() => process.exit(0));
    server.closeAllConnections();
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
}

main().catch((err: unknown) => {
  // ConfigError and InstanceLockError messages name settings, never values. Anything else gets a generic message.
  const known = err instanceof ConfigError || err instanceof InstanceLockError;
  console.error('Worker Runtime failed to start:', known ? (err as Error).message : 'unexpected start-up error');
  process.exit(1);
});
