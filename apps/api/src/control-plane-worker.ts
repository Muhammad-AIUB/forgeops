import 'reflect-metadata';
import { startControlPlaneWorker } from './orchestration/worker/start-control-plane-worker';

/**
 * Control Plane Worker entry point (trusted, ADR-021). Same codebase as the API, started as a separate
 * long-running process: `npm run start:control-plane-worker` (after `npm run build`).
 * Never print configuration values; error messages here name settings, not secrets (C-2).
 */
void startControlPlaneWorker();
