import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * Resolves the Temporal CLI executable the Temporal integration tests start their ephemeral dev server from.
 *
 * Order: `TEMPORAL_CLI_PATH` (CI sets it, see scripts/ci/install-temporal-cli.sh), then a `temporal`
 * executable on PATH. No platform-specific default path: a missing CLI fails the test file with an
 * explicit message instead of silently pointing at a path that only exists on one machine.
 */
export function resolveTemporalCli(): string {
  const fromEnv = process.env.TEMPORAL_CLI_PATH?.trim();
  if (fromEnv) {
    assertExecutable(fromEnv, 'TEMPORAL_CLI_PATH');
    return fromEnv;
  }
  const names = process.platform === 'win32' ? ['temporal.exe', 'temporal'] : ['temporal'];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  throw new Error(
    'Temporal CLI not found: set TEMPORAL_CLI_PATH to the temporal executable or put `temporal` on PATH ' +
      '(see docs/LOCAL_DEVELOPMENT.md).',
  );
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function assertExecutable(path: string, source: string): void {
  if (!isExecutable(path)) throw new Error(`${source} does not point to an executable Temporal CLI: ${path}`);
}
