import { z } from 'zod';

/**
 * Allowlisted Activity Registry (WORKFLOW_DEFINITION.md §4, ADR-004, ADR-008, ADR-021).
 *
 * This catalog is the single source of truth shared by the API (validation, UI catalog),
 * the Control Plane Worker (input/result validation, timeouts, retries) and the Worker Runtime
 * (allowlist + implementations). Both processes build from the same commit, so they always
 * agree on the Registry version (provisional answer to ADR-021 open point 4).
 *
 * Rules: no shell commands, no secrets (ADR-011), no dynamic code, credential-free.
 */
export const REGISTRY_VERSION = '2026.11.30-1';

export const RISK_LEVELS = ['low', 'medium', 'high'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export type FieldType = 'string' | 'text' | 'number' | 'boolean' | 'select';

/** Describes one input field so the builder can render a form. Validation uses `inputSchema`. */
export interface ActivityInputField {
  name: string;
  label: string;
  type: FieldType;
  required: boolean;
  description?: string;
  placeholder?: string;
  min?: number;
  max?: number;
  maxLength?: number;
  options?: readonly string[];
  defaultValue?: string | number | boolean;
}

export interface ActivityRetryPolicy {
  maximumAttempts: number;
  initialIntervalSeconds: number;
  backoffCoefficient: number;
  maximumIntervalSeconds: number;
}

export interface ActivityAvailability {
  status: 'available' | 'unavailable';
  reason?: string;
}

export interface ActivityDefinition<I extends z.ZodType = z.ZodType, R extends z.ZodType = z.ZodType> {
  type: string;
  version: number;
  displayName: string;
  description: string;
  category: 'core' | 'release' | 'network';
  risk: RiskLevel;
  /** Minimum approval set by the Registry. Steps may add approval, never remove it (ADR-008). */
  approvalRequired: boolean;
  simulated: boolean;
  timeoutSeconds: number;
  retry: ActivityRetryPolicy;
  availability: ActivityAvailability;
  inputFields: readonly ActivityInputField[];
  inputSchema: I;
  resultSchema: R;
}

const defaultRetry: ActivityRetryPolicy = {
  maximumAttempts: 3,
  initialIntervalSeconds: 2,
  backoffCoefficient: 2,
  maximumIntervalSeconds: 30,
};

const logMessage = {
  type: 'core.log-message',
  version: 1,
  displayName: 'Log message',
  description: 'Writes a bounded message to the execution log. Has no other side effects.',
  category: 'core',
  risk: 'low',
  approvalRequired: false,
  simulated: false,
  timeoutSeconds: 10,
  retry: defaultRetry,
  availability: { status: 'available' },
  inputFields: [
    { name: 'message', label: 'Message', type: 'text', required: true, maxLength: 1000, placeholder: 'Starting release checks' },
    { name: 'level', label: 'Level', type: 'select', required: false, options: ['info', 'warn'], defaultValue: 'info' },
  ],
  inputSchema: z
    .object({
      message: z.string().trim().min(1).max(1000),
      level: z.enum(['info', 'warn']).default('info'),
    })
    .strict(),
  resultSchema: z.object({ logged: z.literal(true), length: z.number().int().nonnegative() }).strict(),
} satisfies ActivityDefinition;

const wait = {
  type: 'core.wait',
  version: 1,
  displayName: 'Wait',
  description: 'Pauses the workflow for a fixed number of seconds (1–300).',
  category: 'core',
  risk: 'low',
  approvalRequired: false,
  simulated: false,
  timeoutSeconds: 330,
  retry: defaultRetry,
  availability: { status: 'available' },
  inputFields: [{ name: 'seconds', label: 'Seconds', type: 'number', required: true, min: 1, max: 300, defaultValue: 5 }],
  inputSchema: z.object({ seconds: z.number().int().min(1).max(300) }).strict(),
  resultSchema: z.object({ waitedSeconds: z.number().int().min(1).max(300) }).strict(),
} satisfies ActivityDefinition;

const checksum = {
  type: 'core.checksum',
  version: 1,
  displayName: 'Compute checksum',
  description: 'Computes the SHA-256 checksum of a provided text value.',
  category: 'core',
  risk: 'low',
  approvalRequired: false,
  simulated: false,
  timeoutSeconds: 10,
  retry: defaultRetry,
  availability: { status: 'available' },
  inputFields: [{ name: 'text', label: 'Text', type: 'text', required: true, maxLength: 10000 }],
  inputSchema: z.object({ text: z.string().min(1).max(10000) }).strict(),
  resultSchema: z
    .object({ algorithm: z.literal('sha256'), digest: z.string().regex(/^[a-f0-9]{64}$/) })
    .strict(),
} satisfies ActivityDefinition;

const validateJson = {
  type: 'core.validate-json',
  version: 1,
  displayName: 'Validate JSON document',
  description: 'Checks that a JSON document parses and contains the listed top-level keys.',
  category: 'core',
  risk: 'low',
  approvalRequired: false,
  simulated: false,
  timeoutSeconds: 10,
  retry: defaultRetry,
  availability: { status: 'available' },
  inputFields: [
    { name: 'document', label: 'JSON document', type: 'text', required: true, maxLength: 20000 },
    {
      name: 'requiredKeys',
      label: 'Required top-level keys (comma separated)',
      type: 'string',
      required: false,
      maxLength: 500,
    },
  ],
  inputSchema: z
    .object({
      document: z.string().min(1).max(20000),
      requiredKeys: z.string().max(500).optional(),
    })
    .strict(),
  resultSchema: z
    .object({
      valid: z.boolean(),
      missingKeys: z.array(z.string().max(200)).max(100),
      error: z.string().max(500).optional(),
    })
    .strict(),
} satisfies ActivityDefinition;

const simulatedDeploy = {
  type: 'release.simulated-deploy',
  version: 1,
  displayName: 'Simulated deployment',
  description:
    'SIMULATION ONLY. Records a simulated deployment of a version to a named environment. It performs no real deployment and contacts no external system.',
  category: 'release',
  risk: 'high',
  approvalRequired: true,
  simulated: true,
  timeoutSeconds: 60,
  retry: { ...defaultRetry, maximumAttempts: 2 },
  availability: { status: 'available' },
  inputFields: [
    { name: 'environment', label: 'Environment', type: 'select', required: true, options: ['staging', 'production'] },
    { name: 'version', label: 'Version label', type: 'string', required: true, maxLength: 100, placeholder: 'v1.4.2' },
  ],
  inputSchema: z
    .object({
      environment: z.enum(['staging', 'production']),
      version: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9._\-+]+$/),
    })
    .strict(),
  resultSchema: z
    .object({
      simulated: z.literal(true),
      environment: z.enum(['staging', 'production']),
      version: z.string().max(100),
      deploymentRef: z.string().max(100),
    })
    .strict(),
} satisfies ActivityDefinition;

const checkUrl = {
  type: 'http.check-url',
  version: 1,
  displayName: 'Check URL',
  description: 'Performs an HTTP GET against a URL and reports the status code.',
  category: 'network',
  risk: 'medium',
  approvalRequired: false,
  simulated: false,
  timeoutSeconds: 30,
  retry: defaultRetry,
  availability: {
    status: 'unavailable',
    reason: 'Worker Runtime network egress restrictions are not designed yet (ADR-021 open point 5).',
  },
  inputFields: [{ name: 'url', label: 'URL', type: 'string', required: true, maxLength: 2000 }],
  inputSchema: z.object({ url: z.url().max(2000) }).strict(),
  resultSchema: z.object({ statusCode: z.number().int(), durationMs: z.number().int() }).strict(),
} satisfies ActivityDefinition;

export const ACTIVITY_REGISTRY: readonly ActivityDefinition[] = [
  logMessage,
  wait,
  checksum,
  validateJson,
  simulatedDeploy,
  checkUrl,
];

export function findActivity(type: string, version?: number): ActivityDefinition | undefined {
  return ACTIVITY_REGISTRY.find((a) => a.type === type && (version === undefined || a.version === version));
}

export function latestActivityVersion(type: string): ActivityDefinition | undefined {
  return ACTIVITY_REGISTRY.filter((a) => a.type === type).sort((a, b) => b.version - a.version)[0];
}
