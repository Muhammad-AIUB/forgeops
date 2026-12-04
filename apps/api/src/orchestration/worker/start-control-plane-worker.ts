import { loadConfig, type AppConfig } from '../../common/config/config';
import { runControlPlaneWorker } from './run-control-plane-worker';

export interface StartControlPlaneWorkerDeps {
  load?: () => AppConfig;
  run?: (config: AppConfig) => Promise<void>;
  report?: (line: string) => void;
  exit?: (code: number) => void;
}

/**
 * Process entry of the Control Plane Worker. Configuration is loaded INSIDE the promise chain, so a
 * configuration error reaches the handler below instead of escaping as an uncaught exception, which Node.js
 * prints with every property of the error (a URL TypeError carries the whole value in `input`) (C-2).
 * The handler prints the error message only; messages from loadConfig and the key store name settings, never
 * values.
 */
export function startControlPlaneWorker(deps: StartControlPlaneWorkerDeps = {}): Promise<void> {
  const load = deps.load ?? (() => loadConfig());
  const run = deps.run ?? runControlPlaneWorker;
  const report = deps.report ?? ((line: string) => console.error(line));
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  return Promise.resolve()
    .then(() => run(load()))
    .then(
      () => exit(0),
      (err: unknown) => {
        report(`Control Plane Worker failed: ${err instanceof Error ? err.message : 'unknown error'}`);
        exit(1);
      },
    );
}
