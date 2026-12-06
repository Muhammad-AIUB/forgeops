import { readFileSync } from 'node:fs';
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { resolve } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../common/config/config';

export interface DispatchKeys {
  /** Control Plane job-signing key (trusted process only). */
  controlPlanePrivateKey: KeyObject;
  /** Verify Worker Runtime result signatures (ADR-021 §4.2 b): the active key, then an optional previous key (F-06). */
  workerRuntimePublicKeys: readonly KeyObject[];
  /** Non-secret key identifiers (SHA-256 of the SPKI public key, 16 hex) for logs and rotation. */
  keyIds: { controlPlane: string; workerRuntime: readonly string[] };
}

/** Local-development key locations (`npm run keys:generate`). Never used in production (F-03). */
export const DEV_DISPATCH_PRIVATE_KEY_PATH = '../../.secrets/control-plane-ed25519.pem';
export const DEV_WORKER_RUNTIME_PUBLIC_KEY_PATH = '../../.secrets/worker-runtime-ed25519.pub.pem';

/**
 * Loads the dispatch keys. The API process imports OrchestrationModule but never dispatches, so nothing is
 * loaded until `get()` is called; the Control Plane Worker calls it at start-up so a missing or invalid key
 * stops the worker before it polls Temporal (fail closed, ADR-021 security assessment F-03).
 *
 * Checks: explicit paths in production; readable PEM; Ed25519; the Control Plane and Worker Runtime keys
 * are different key pairs (F-07); at most one previous Worker Runtime key, different from the active one.
 * Key material is never logged; errors name the setting only.
 */
@Injectable()
export class DispatchKeyStore {
  private keys: DispatchKeys | undefined;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  get(): DispatchKeys {
    this.keys ??= loadDispatchKeys(this.config);
    return this.keys;
  }
}

export class DispatchKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DispatchKeyError';
  }
}

export function loadDispatchKeys(
  config: Pick<AppConfig, 'NODE_ENV' | 'DISPATCH_PRIVATE_KEY_PATH' | 'WORKER_RUNTIME_PUBLIC_KEY_PATH' | 'WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH'>,
): DispatchKeys {
  const production = config.NODE_ENV === 'production';
  const privatePath = pathFor(config.DISPATCH_PRIVATE_KEY_PATH, DEV_DISPATCH_PRIVATE_KEY_PATH, 'DISPATCH_PRIVATE_KEY_PATH', production);
  const publicPath = pathFor(config.WORKER_RUNTIME_PUBLIC_KEY_PATH, DEV_WORKER_RUNTIME_PUBLIC_KEY_PATH, 'WORKER_RUNTIME_PUBLIC_KEY_PATH', production);

  const controlPlanePrivateKey = loadKey(privatePath, 'private', 'DISPATCH_PRIVATE_KEY_PATH');
  const workerRuntimePublicKeys = [loadKey(publicPath, 'public', 'WORKER_RUNTIME_PUBLIC_KEY_PATH')];
  if (config.WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH !== undefined) {
    workerRuntimePublicKeys.push(loadKey(config.WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH, 'public', 'WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH'));
  }

  const controlPlane = dispatchKeyId(createPublicKey(controlPlanePrivateKey));
  const workerRuntime = workerRuntimePublicKeys.map(dispatchKeyId);
  if (workerRuntime.includes(controlPlane)) {
    // One key pair for both directions would let the Worker Runtime's key sign jobs (F-07).
    throw new DispatchKeyError('The Worker Runtime key pair must differ from the Control Plane key pair');
  }
  if (workerRuntime.length === 2 && workerRuntime[0] === workerRuntime[1]) {
    throw new DispatchKeyError('WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH must name a different key than WORKER_RUNTIME_PUBLIC_KEY_PATH');
  }
  return { controlPlanePrivateKey, workerRuntimePublicKeys, keyIds: { controlPlane, workerRuntime } };
}

/** Non-secret identifier of a public key: first 16 hex characters of SHA-256 over its SPKI DER encoding. */
export function dispatchKeyId(publicKey: KeyObject): string {
  return createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);
}

function pathFor(configured: string | undefined, devDefault: string, setting: string, production: boolean): string {
  if (configured !== undefined) return configured;
  if (production) throw new DispatchKeyError(`${setting} is required in production`);
  return devDefault;
}

function loadKey(path: string, kind: 'public' | 'private', setting: string): KeyObject {
  let pem: string;
  try {
    pem = readFileSync(resolve(path), 'utf8');
  } catch {
    throw new DispatchKeyError(`Cannot read the ${kind} key configured by ${setting}`);
  }
  let key: KeyObject;
  try {
    key = kind === 'public' ? createPublicKey(pem) : createPrivateKey(pem);
  } catch {
    throw new DispatchKeyError(`The key configured by ${setting} is not a valid ${kind} key`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new DispatchKeyError(`The key configured by ${setting} is not Ed25519`);
  return key;
}
