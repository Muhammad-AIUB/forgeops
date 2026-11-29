import { readFileSync } from 'node:fs';
import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { resolve } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../common/config/config';

export interface DispatchKeys {
  /** Control Plane job-signing key (trusted process only). */
  controlPlanePrivateKey: KeyObject;
  /** Verifies Worker Runtime result signatures (ADR-021 §4.2 b). */
  workerRuntimePublicKey: KeyObject;
}

/**
 * Loads the dispatch keys lazily, on the first dispatch, so the API process (which imports
 * OrchestrationModule but never dispatches) does not need them. Paths come from config; key material is
 * never logged. These are provisional local-development keys (`npm run keys:generate`); key generation,
 * storage, rotation and revocation are an open point of ADR-021 §7.
 */
@Injectable()
export class DispatchKeyStore {
  private keys: DispatchKeys | undefined;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  get(): DispatchKeys {
    this.keys ??= {
      controlPlanePrivateKey: loadKey(this.config.DISPATCH_PRIVATE_KEY_PATH, 'private', 'DISPATCH_PRIVATE_KEY_PATH'),
      workerRuntimePublicKey: loadKey(this.config.WORKER_RUNTIME_PUBLIC_KEY_PATH, 'public', 'WORKER_RUNTIME_PUBLIC_KEY_PATH'),
    };
    return this.keys;
  }
}

export class DispatchKeyError extends Error {}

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
