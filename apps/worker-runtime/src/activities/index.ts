import { createHash } from 'node:crypto';
import type { LogLevel, RUNTIME_FAILURE_CATEGORIES } from '@forgeops/contracts';

/** Categories the untrusted runtime may report (security review). */
type FailureCategory = (typeof RUNTIME_FAILURE_CATEGORIES)[number];

/**
 * Allowlisted, credential-free activity implementations (ADR-004, ADR-011, ADR-021).
 *
 * Hard rules for every implementation in this folder:
 * - no shell, no child_process, no eval / new Function, no dynamic code;
 * - no network access (egress is not designed yet, ADR-021 open point 5);
 * - no filesystem writes; no environment reads; no secrets;
 * - idempotent: a lost response makes the Control Plane Worker re-send the same logical attempt
 *   with a new jobId (ADR-021 §4.8), so running twice must be harmless.
 *
 * Inputs arrive already validated against the Registry input schema.
 */
export interface ActivityContext {
  executionId: string;
  stepId: string;
  attempt: number;
  /** Aborted when the Control Plane Worker disconnects or the process shuts down. */
  signal: AbortSignal;
}

export interface ActivityLog {
  level: LogLevel;
  message: string;
}

export type ActivityOutcome =
  | { outcome: 'succeeded'; output: unknown; logs: ActivityLog[] }
  | {
      outcome: 'failed';
      output?: unknown;
      failure: { category: FailureCategory; message: string; retryable: boolean };
      logs: ActivityLog[];
    };

export type ActivityImplementation = (input: Record<string, unknown>, ctx: ActivityContext) => Promise<ActivityOutcome>;

/** Upper bound for core.wait, independent of the Registry schema (defence in depth). */
export const MAX_WAIT_SECONDS = 300;

const logMessage: ActivityImplementation = (input) => {
  const message = String(input.message);
  const level = input.level === 'warn' ? 'warn' : 'info';
  return Promise.resolve({
    outcome: 'succeeded',
    output: { logged: true, length: message.length },
    logs: [{ level, message }],
  });
};

const wait: ActivityImplementation = (input, ctx) => {
  const seconds = Math.min(Math.max(Math.trunc(Number(input.seconds)), 1), MAX_WAIT_SECONDS);
  return new Promise((resolve) => {
    if (ctx.signal.aborted) {
      resolve(cancelled());
      return;
    }
    const timer = setTimeout(() => {
      ctx.signal.removeEventListener('abort', onAbort);
      resolve({
        outcome: 'succeeded',
        output: { waitedSeconds: seconds },
        logs: [{ level: 'info', message: `Waited ${seconds} second(s)` }],
      });
    }, seconds * 1000);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(cancelled());
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
  });
};

function cancelled(): ActivityOutcome {
  return {
    outcome: 'failed',
    failure: { category: 'CANCELLED', message: 'The job was cancelled before it finished', retryable: false },
    logs: [],
  };
}

const checksum: ActivityImplementation = (input) => {
  const digest = createHash('sha256').update(String(input.text), 'utf8').digest('hex');
  return Promise.resolve({
    outcome: 'succeeded',
    output: { algorithm: 'sha256', digest },
    logs: [{ level: 'info', message: `Computed SHA-256 checksum ${digest}` }],
  });
};

const validateJson: ActivityImplementation = (input) => {
  const requiredKeys = typeof input.requiredKeys === 'string'
    ? input.requiredKeys
        .split(',')
        .map((k) => k.trim())
        .filter((k) => k.length > 0)
        .slice(0, 100)
    : [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(String(input.document));
  } catch {
    return Promise.resolve(invalidDocument([], 'Document is not valid JSON'));
  }

  const isObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  if (requiredKeys.length > 0 && !isObject) {
    return Promise.resolve(invalidDocument(requiredKeys, 'Document is not a JSON object'));
  }
  const missingKeys = isObject
    ? requiredKeys.filter((k) => !Object.prototype.hasOwnProperty.call(parsed, k))
    : [];
  if (missingKeys.length > 0) {
    return Promise.resolve(invalidDocument(missingKeys, `Missing ${missingKeys.length} required key(s)`));
  }
  return Promise.resolve({
    outcome: 'succeeded',
    output: { valid: true, missingKeys: [] },
    logs: [{ level: 'info', message: 'JSON document is valid' }],
  });
};

/**
 * A validation step that finds an invalid document fails the step (permanent: retrying the same input
 * cannot change the answer). The structured output is still returned for the execution log.
 */
function invalidDocument(missingKeys: string[], error: string): ActivityOutcome {
  const keys = missingKeys.map((k) => k.slice(0, 200));
  return {
    outcome: 'failed',
    output: { valid: false, missingKeys: keys, error },
    failure: { category: 'PERMANENT', message: `JSON validation failed: ${error}`, retryable: false },
    logs: [{ level: 'warn', message: `JSON validation failed: ${error}` }],
  };
}

const simulatedDeploy: ActivityImplementation = (input, ctx) => {
  const environment = String(input.environment);
  const version = String(input.version);
  // Deterministic reference: re-running the same logical attempt yields the same "deployment".
  const deploymentRef = `sim-${createHash('sha256')
    .update(`${ctx.executionId}:${ctx.stepId}:${ctx.attempt}:${environment}:${version}`)
    .digest('hex')
    .slice(0, 16)}`;
  return Promise.resolve({
    outcome: 'succeeded',
    output: { simulated: true, environment, version, deploymentRef },
    logs: [
      {
        level: 'info',
        message: `SIMULATION ONLY: recorded a simulated deployment of ${version} to ${environment} (${deploymentRef}). No real deployment was performed and no external system was contacted.`,
      },
    ],
  });
};

/**
 * Implementations by `type@version`. `http.check-url` is deliberately absent: it is unavailable until
 * Worker Runtime egress restrictions are designed (ADR-021 open point 5).
 */
export const ACTIVITY_IMPLEMENTATIONS: ReadonlyMap<string, ActivityImplementation> = new Map([
  ['core.log-message@1', logMessage],
  ['core.wait@1', wait],
  ['core.checksum@1', checksum],
  ['core.validate-json@1', validateJson],
  ['release.simulated-deploy@1', simulatedDeploy],
]);

export function implementationKey(type: string, version: number): string {
  return `${type}@${version}`;
}
