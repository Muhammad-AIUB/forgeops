import { REGISTRY_VERSION } from '@forgeops/contracts';
import { loadConfig } from './config';
import { JobProcessor } from './job-processor';
import { createWorkerRuntimeServer } from './server';

/**
 * Untrusted Worker Runtime entry point (ADR-021). Holds no database, Temporal or API credentials; only the
 * Control Plane public key (to verify jobs) and its own result-signing private key.
 */
function main(): void {
  const config = loadConfig();
  const processor = new JobProcessor({
    controlPlanePublicKey: config.controlPlanePublicKey,
    workerRuntimePrivateKey: config.workerRuntimePrivateKey,
  });
  const log = (msg: string): void => console.log(JSON.stringify({ time: new Date().toISOString(), msg }));
  const server = createWorkerRuntimeServer(processor, log);

  server.listen(config.port, config.host, () => {
    log(`Worker Runtime listening on http://${config.host}:${config.port} (registry ${REGISTRY_VERSION})`);
  });

  const stop = (signal: string): void => {
    log(`received ${signal}, shutting down`);
    server.close(() => process.exit(0));
    server.closeAllConnections();
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
}

try {
  main();
} catch (err) {
  console.error('Worker Runtime failed to start:', err instanceof Error ? err.message : 'unknown error');
  process.exit(1);
}
