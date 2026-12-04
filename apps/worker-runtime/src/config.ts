import { readFileSync } from 'node:fs';
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { resolve } from 'node:path';

/**
 * Worker Runtime configuration (ADR-021). The Worker Runtime is UNTRUSTED: it reads only its port, its mode
 * and the key files it needs. It never reads DATABASE_URL, Temporal or API settings, and holds no
 * credentials for them.
 *
 * Fail-closed rules (ADR-021 security assessment):
 * - a process environment that carries a control-plane credential refuses to start (F-05);
 * - production (NODE_ENV=production) requires explicit key paths: the local-development `.secrets/`
 *   defaults are never used there (F-03);
 * - the Control Plane key and the Worker Runtime key must be different key pairs (F-07);
 * - an optional previous Control Plane public key supports rotation (F-06).
 */
export type RuntimeMode = 'development' | 'test' | 'production';

export interface WorkerRuntimeConfig {
  mode: RuntimeMode;
  port: number;
  host: string;
  /** Verify job envelopes signed by the Control Plane Worker: the active key first, then an optional previous key. */
  controlPlanePublicKeys: readonly KeyObject[];
  /** Signs result envelopes so the Control Plane Worker can attest their origin (ADR-021 §4.2 b). */
  workerRuntimePrivateKey: KeyObject;
  /** Non-secret key identifiers (SHA-256 of the SPKI public key, 16 hex) for startup logs and rotation. */
  keyIds: { controlPlane: readonly string[]; workerRuntime: string };
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const DEFAULT_PORT = 4100;
const DEV_CONTROL_PLANE_PUBLIC_KEY_PATH = '../../.secrets/control-plane-ed25519.pub.pem';
const DEV_WORKER_RUNTIME_PRIVATE_KEY_PATH = '../../.secrets/worker-runtime-ed25519.pem';

/**
 * Environment variables that hold control-plane credentials or control-plane-only settings. The Worker
 * Runtime must never receive them (ADR-021 §1, CLAUDE.md constraints). Matching is by exact name or prefix.
 */
export const FORBIDDEN_ENV_NAMES: readonly string[] = [
  'DATABASE_URL',
  'TEMPORAL_API_KEY',
  'DISPATCH_PRIVATE_KEY_PATH',
  'BOOTSTRAP_OWNER_PASSWORD',
  'E2E_OPERATOR_PASSWORD',
  'SESSION_SECRET',
  // libpq connection settings (credentials or where to find them).
  'PGPASSWORD',
  'PGPASSFILE',
  'PGUSER',
  'PGHOST',
  'PGHOSTADDR',
  'PGDATABASE',
  'PGSERVICE',
  'PGSERVICEFILE',
  'PGSSLKEY',
  'PGSSLCERT',
];
export const FORBIDDEN_ENV_PREFIXES: readonly string[] = ['DATABASE_', 'POSTGRES_', 'TEMPORAL_', 'DISPATCH_', 'BOOTSTRAP_'];

/** Names (never values) of forbidden variables present in `env`. */
export function forbiddenEnvironmentNames(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((name) => env[name] !== undefined)
    .filter((name) => {
      const upper = name.toUpperCase();
      return FORBIDDEN_ENV_NAMES.includes(upper) || FORBIDDEN_ENV_PREFIXES.some((p) => upper.startsWith(p));
    })
    .sort();
}

/**
 * Variables the Worker Runtime process keeps after start-up. Everything else is deleted from
 * `process.env` once the configuration is loaded, so activity code cannot read unrelated settings (F-05).
 * The OS entries are needed by Node itself on Windows and POSIX.
 */
export const RETAINED_ENV_NAMES: readonly string[] = ['NODE_ENV', 'PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'TZ', 'LANG'];

/** Removes every variable not in RETAINED_ENV_NAMES. Returns the number removed (names are not logged). */
export function scrubEnvironment(env: NodeJS.ProcessEnv): number {
  let removed = 0;
  for (const name of Object.keys(env)) {
    if (!RETAINED_ENV_NAMES.includes(name.toUpperCase())) {
      delete env[name];
      removed += 1;
    }
  }
  return removed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerRuntimeConfig {
  const forbidden = forbiddenEnvironmentNames(env);
  if (forbidden.length > 0) {
    // Names only, never values.
    throw new ConfigError(
      `Refusing to start: the Worker Runtime must not receive control-plane credentials or settings (${forbidden.join(', ')}). ` +
        'Start it with a minimal environment (npm run start -w @forgeops/worker-runtime does this).',
    );
  }

  const modeRaw = env.NODE_ENV ?? 'development';
  if (modeRaw !== 'development' && modeRaw !== 'test' && modeRaw !== 'production') {
    throw new ConfigError('Invalid configuration: NODE_ENV');
  }
  const mode: RuntimeMode = modeRaw;

  const portRaw = env.WORKER_RUNTIME_PORT ?? String(DEFAULT_PORT);
  if (!/^\d{1,5}$/.test(portRaw)) throw new ConfigError('Invalid configuration: WORKER_RUNTIME_PORT');
  const port = Number(portRaw);
  if (port < 1 || port > 65535) throw new ConfigError('Invalid configuration: WORKER_RUNTIME_PORT');

  const publicKeyPath = keyPath(env, 'CONTROL_PLANE_PUBLIC_KEY_PATH', DEV_CONTROL_PLANE_PUBLIC_KEY_PATH, mode);
  const privateKeyPath = keyPath(env, 'WORKER_RUNTIME_PRIVATE_KEY_PATH', DEV_WORKER_RUNTIME_PRIVATE_KEY_PATH, mode);
  const previousPath = env.CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH;
  if (previousPath !== undefined && previousPath.trim() === '') {
    throw new ConfigError('Invalid configuration: CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH');
  }

  const controlPlanePublicKeys = [loadEd25519Key(publicKeyPath, 'public', 'CONTROL_PLANE_PUBLIC_KEY_PATH')];
  if (previousPath !== undefined) {
    controlPlanePublicKeys.push(loadEd25519Key(resolve(previousPath), 'public', 'CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH'));
  }
  const workerRuntimePrivateKey = loadEd25519Key(privateKeyPath, 'private', 'WORKER_RUNTIME_PRIVATE_KEY_PATH');

  const controlPlaneIds = controlPlanePublicKeys.map(keyId);
  const workerRuntimeId = keyId(createPublicKey(workerRuntimePrivateKey));
  if (controlPlaneIds.includes(workerRuntimeId)) {
    // One key pair for both directions would let anything holding the runtime key sign jobs (F-07).
    throw new ConfigError('The Worker Runtime key pair must differ from the Control Plane key pair.');
  }
  if (controlPlaneIds.length === 2 && controlPlaneIds[0] === controlPlaneIds[1]) {
    throw new ConfigError('CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH must name a different key than CONTROL_PLANE_PUBLIC_KEY_PATH.');
  }

  return {
    mode,
    port,
    // Binds to loopback only (ADR-021 §4.1: plain HTTP is allowed on localhost only). A networked
    // deployment needs a TLS-terminating front end, which is not designed yet (security assessment R-04).
    host: '127.0.0.1',
    controlPlanePublicKeys,
    workerRuntimePrivateKey,
    keyIds: { controlPlane: controlPlaneIds, workerRuntime: workerRuntimeId },
  };
}

function keyPath(env: NodeJS.ProcessEnv, setting: string, devDefault: string, mode: RuntimeMode): string {
  const value = env[setting];
  if (value === undefined || value.trim() === '') {
    // Production never falls back to the local-development key location (F-03).
    if (mode === 'production') throw new ConfigError(`Invalid configuration: ${setting} is required in production`);
    if (value !== undefined) throw new ConfigError(`Invalid configuration: ${setting}`);
    return resolve(devDefault);
  }
  return resolve(value);
}

/** Non-secret identifier of a public key: first 16 hex characters of SHA-256 over its SPKI DER encoding. */
export function keyId(publicKey: KeyObject): string {
  return createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);
}

function loadEd25519Key(path: string, kind: 'public' | 'private', setting: string): KeyObject {
  let pem: string;
  try {
    pem = readFileSync(path, 'utf8');
  } catch {
    // Name the setting, never the key material.
    throw new ConfigError(`Cannot read the ${kind} key configured by ${setting}. Run "npm run keys:generate" for local development.`);
  }
  let key: KeyObject;
  try {
    key = kind === 'public' ? createPublicKey(pem) : createPrivateKey(pem);
  } catch {
    throw new ConfigError(`The key configured by ${setting} is not a valid ${kind} key.`);
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new ConfigError(`The key configured by ${setting} is not an Ed25519 key.`);
  }
  return key;
}
