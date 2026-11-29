import { readFileSync } from 'node:fs';
import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { resolve } from 'node:path';

/**
 * Worker Runtime configuration (ADR-021). The Worker Runtime is UNTRUSTED: it reads only its port and the
 * two key files it needs. It never reads DATABASE_URL, Temporal or API settings, and holds no credentials
 * for them. The keys are provisional local-development keys (`npm run keys:generate`); key management is
 * an open point of ADR-021 §7.
 */
export interface WorkerRuntimeConfig {
  port: number;
  host: string;
  /** Verifies job envelopes signed by the Control Plane Worker. */
  controlPlanePublicKey: KeyObject;
  /** Signs result envelopes so the Control Plane Worker can attest their origin (ADR-021 §4.2 b). */
  workerRuntimePrivateKey: KeyObject;
}

const DEFAULT_PORT = 4100;
const DEFAULT_CONTROL_PLANE_PUBLIC_KEY_PATH = '../../.secrets/control-plane-ed25519.pub.pem';
const DEFAULT_WORKER_RUNTIME_PRIVATE_KEY_PATH = '../../.secrets/worker-runtime-ed25519.pem';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerRuntimeConfig {
  const portRaw = env.WORKER_RUNTIME_PORT ?? String(DEFAULT_PORT);
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid configuration: WORKER_RUNTIME_PORT');
  }
  const publicKeyPath = resolve(env.CONTROL_PLANE_PUBLIC_KEY_PATH ?? DEFAULT_CONTROL_PLANE_PUBLIC_KEY_PATH);
  const privateKeyPath = resolve(env.WORKER_RUNTIME_PRIVATE_KEY_PATH ?? DEFAULT_WORKER_RUNTIME_PRIVATE_KEY_PATH);

  return {
    port,
    // Local development binds to loopback only (ADR-021 §4.1: plain HTTP allowed on localhost only).
    host: '127.0.0.1',
    controlPlanePublicKey: loadEd25519Key(publicKeyPath, 'public', 'CONTROL_PLANE_PUBLIC_KEY_PATH'),
    workerRuntimePrivateKey: loadEd25519Key(privateKeyPath, 'private', 'WORKER_RUNTIME_PRIVATE_KEY_PATH'),
  };
}

function loadEd25519Key(path: string, kind: 'public' | 'private', setting: string): KeyObject {
  let pem: string;
  try {
    pem = readFileSync(path, 'utf8');
  } catch {
    // Name the setting, never the key material.
    throw new Error(`Cannot read the ${kind} key configured by ${setting}. Run "npm run keys:generate" for local development.`);
  }
  const key = kind === 'public' ? createPublicKey(pem) : createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`The key configured by ${setting} is not an Ed25519 key.`);
  }
  return key;
}
