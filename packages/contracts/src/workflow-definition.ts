import { z } from 'zod';
import { ACTIVITY_REGISTRY, type ActivityDefinition } from './activity-registry';

/**
 * Workflow definition format (WORKFLOW_DEFINITION.md, ADR-005, ADR-006, ADR-008).
 * - No client-authored version number (ADR-005).
 * - Steps run sequentially in array order; there is no `dependsOn` (ADR-006).
 * - A step may add an approval requirement; it may never remove a Registry minimum (ADR-008).
 */
export const DEFINITION_LIMITS = {
  maxSteps: 50,
  maxDefinitionBytes: 256 * 1024,
  maxStepNameLength: 120,
} as const;

export const STEP_ID_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;

export const workflowStepSchema = z
  .object({
    id: z.string().regex(STEP_ID_PATTERN, 'Step id must be lowercase letters, digits and dashes, starting with a letter'),
    name: z.string().trim().min(1).max(DEFINITION_LIMITS.maxStepNameLength),
    activityType: z.string().min(1).max(100),
    activityVersion: z.number().int().positive(),
    inputs: z.record(z.string(), z.unknown()),
    /** `true` adds an approval gate. `false` is rejected for activities whose Registry minimum requires approval. */
    requiresApproval: z.boolean().optional(),
  })
  .strict();
export type WorkflowStep = z.infer<typeof workflowStepSchema>;

/** Shape-only schema used for drafts (drafts may be incomplete but must be well-formed). */
export const workflowDefinitionSchema = z
  .object({
    steps: z.array(workflowStepSchema).max(DEFINITION_LIMITS.maxSteps),
  })
  .strict();
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;

export interface DefinitionIssue {
  /** JSON-path-like location, e.g. `steps[2].inputs.seconds`. */
  path: string;
  code:
    | 'EMPTY_WORKFLOW'
    | 'DUPLICATE_STEP_ID'
    | 'UNKNOWN_ACTIVITY'
    | 'ACTIVITY_UNAVAILABLE'
    | 'INVALID_INPUT'
    | 'APPROVAL_WEAKENED'
    | 'TOO_LARGE'
    | 'INVALID_SHAPE';
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  issues: DefinitionIssue[];
}

/** Effective approval for a step: Registry minimum OR step addition (ADR-008). */
export function effectiveApprovalRequired(step: Pick<WorkflowStep, 'requiresApproval'>, activity: ActivityDefinition): boolean {
  return activity.approvalRequired || step.requiresApproval === true;
}

/**
 * Full publish-time validation. The backend always runs this; the frontend runs it for feedback only.
 */
export function validateWorkflowDefinition(
  raw: unknown,
  registry: readonly ActivityDefinition[] = ACTIVITY_REGISTRY,
): ValidationResult {
  const issues: DefinitionIssue[] = [];

  const size = new TextEncoder().encode(JSON.stringify(raw ?? null)).length;
  if (size > DEFINITION_LIMITS.maxDefinitionBytes) {
    issues.push({ path: '', code: 'TOO_LARGE', message: `Definition exceeds ${DEFINITION_LIMITS.maxDefinitionBytes} bytes` });
    return { valid: false, issues };
  }

  const parsed = workflowDefinitionSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      issues.push({ path: formatPath(issue.path), code: 'INVALID_SHAPE', message: issue.message });
    }
    return { valid: false, issues };
  }

  const { steps } = parsed.data;
  if (steps.length === 0) {
    issues.push({ path: 'steps', code: 'EMPTY_WORKFLOW', message: 'A workflow needs at least one step' });
  }

  const seen = new Set<string>();
  steps.forEach((step, index) => {
    const base = `steps[${index}]`;
    if (seen.has(step.id)) {
      issues.push({ path: `${base}.id`, code: 'DUPLICATE_STEP_ID', message: `Step id "${step.id}" is used more than once` });
    }
    seen.add(step.id);

    const activity = registry.find((a) => a.type === step.activityType && a.version === step.activityVersion);
    if (!activity) {
      issues.push({
        path: `${base}.activityType`,
        code: 'UNKNOWN_ACTIVITY',
        message: `Activity ${step.activityType}@${step.activityVersion} is not in the Activity Registry`,
      });
      return;
    }
    if (activity.availability.status !== 'available') {
      issues.push({
        path: `${base}.activityType`,
        code: 'ACTIVITY_UNAVAILABLE',
        message: `Activity ${activity.type} is unavailable: ${activity.availability.reason ?? 'no reason given'}`,
      });
    }
    if (activity.approvalRequired && step.requiresApproval === false) {
      issues.push({
        path: `${base}.requiresApproval`,
        code: 'APPROVAL_WEAKENED',
        message: `Activity ${activity.type} requires approval; a step cannot remove it`,
      });
    }
    const input = activity.inputSchema.safeParse(step.inputs);
    if (!input.success) {
      for (const issue of input.error.issues) {
        issues.push({ path: `${base}.inputs${issue.path.length ? '.' + formatPath(issue.path) : ''}`, code: 'INVALID_INPUT', message: issue.message });
      }
    }
  });

  return { valid: issues.length === 0, issues };
}

function formatPath(path: readonly PropertyKey[]): string {
  return path
    .map((p, i) => (typeof p === 'number' ? `[${p}]` : `${i === 0 ? '' : '.'}${String(p)}`))
    .join('');
}

/** Immutable, secret-free snapshot passed as the Temporal workflow input (ADR-004 F5). */
export interface ExecutionSnapshot {
  executionId: string;
  workflowId: string;
  workflowName: string;
  workflowVersionId: string;
  versionNumber: number;
  registryVersion: string;
  approvalTimeoutSeconds: number;
  steps: Array<WorkflowStep & { approvalRequired: boolean }>;
}
