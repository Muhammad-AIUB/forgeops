import 'reflect-metadata';
import { loadConfig } from './common/config/config';
import { runControlPlaneWorker } from './orchestration/worker/run-control-plane-worker';

/**
 * Control Plane Worker entry point (trusted, ADR-021). Same codebase as the API, started as a separate
 * long-running process: `npm run start:control-plane-worker` (after `npm run build`).
 */
runControlPlaneWorker(loadConfig()).then(
  () => process.exit(0),
  (err: unknown) => {
    // Never print configuration values; error messages here name settings, not secrets.
    console.error('Control Plane Worker failed:', err instanceof Error ? err.message : 'unknown error');
    process.exit(1);
  },
);
