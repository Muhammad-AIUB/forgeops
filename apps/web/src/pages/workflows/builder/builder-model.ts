import {
  DEFINITION_LIMITS,
  STEP_ID_PATTERN,
  type ActivityDto,
  type DefinitionIssue,
  type WorkflowDefinition,
  type WorkflowStep,
} from '@forgeops/contracts';

/** A step in the editor. `key` is a stable client-only identity (step ids are editable). */
export interface BuilderStep extends WorkflowStep {
  key: string;
}

let keySeq = 0;
export function nextKey(): string {
  keySeq += 1;
  return `s${keySeq}-${Math.random().toString(36).slice(2, 8)}`;
}

export function fromDefinition(def: WorkflowDefinition | null | undefined): BuilderStep[] {
  return (def?.steps ?? []).map((s) => ({ ...s, inputs: { ...s.inputs }, key: nextKey() }));
}

/** The payload shape sent to PUT /workflows/:id/draft. Client keys are stripped. */
export function toDefinition(steps: BuilderStep[]): WorkflowDefinition {
  return {
    steps: steps.map(({ id, name, activityType, activityVersion, inputs, requiresApproval }) => {
      const step: WorkflowStep = { id, name, activityType, activityVersion, inputs };
      if (requiresApproval !== undefined) step.requiresApproval = requiresApproval;
      return step;
    }),
  };
}

export function serialize(steps: BuilderStep[]): string {
  return JSON.stringify(toDefinition(steps));
}

/** Derive a valid, unique step id from an activity type, e.g. core.log-message -> log-message-2. */
export function uniqueStepId(activityType: string, existing: readonly string[]): string {
  const tail = activityType.split('.').pop() ?? 'step';
  let base = tail
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/g, '')
    .slice(0, 55);
  if (!base || !STEP_ID_PATTERN.test(base)) base = 'step';
  if (!existing.includes(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!existing.includes(candidate)) return candidate;
  }
}

export function defaultInputs(activity: ActivityDto): Record<string, unknown> {
  const inputs: Record<string, unknown> = {};
  for (const field of activity.inputFields) {
    if (field.defaultValue !== undefined) inputs[field.name] = field.defaultValue;
  }
  return inputs;
}

export function createStep(activity: ActivityDto, existing: BuilderStep[]): BuilderStep {
  const step: BuilderStep = {
    key: nextKey(),
    id: uniqueStepId(activity.type, existing.map((s) => s.id)),
    name: activity.displayName.slice(0, DEFINITION_LIMITS.maxStepNameLength),
    activityType: activity.type,
    activityVersion: activity.version,
    inputs: defaultInputs(activity),
  };
  // Registry minimum approval is explicit in the definition and cannot be removed (ADR-008).
  if (activity.approvalRequired) step.requiresApproval = true;
  return step;
}

export function moveStep(steps: BuilderStep[], index: number, delta: -1 | 1): BuilderStep[] {
  const target = index + delta;
  if (index < 0 || index >= steps.length || target < 0 || target >= steps.length) return steps;
  const next = steps.slice();
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item!);
  return next;
}

export function removeStep(steps: BuilderStep[], index: number): BuilderStep[] {
  return steps.filter((_, i) => i !== index);
}

export function updateStep(steps: BuilderStep[], index: number, patch: Partial<WorkflowStep>): BuilderStep[] {
  return steps.map((s, i) => (i === index ? { ...s, ...patch } : s));
}

export function setStepInput(steps: BuilderStep[], index: number, name: string, value: unknown): BuilderStep[] {
  return steps.map((s, i) => {
    if (i !== index) return s;
    const inputs = { ...s.inputs };
    if (value === undefined) delete inputs[name];
    else inputs[name] = value;
    return { ...s, inputs };
  });
}

export function setApproval(steps: BuilderStep[], index: number, on: boolean, registryRequired: boolean): BuilderStep[] {
  return steps.map((s, i) => {
    if (i !== index) return s;
    const next = { ...s };
    if (registryRequired || on) next.requiresApproval = true;
    else delete next.requiresApproval;
    return next;
  });
}

const STEP_PATH = /^steps\[(\d+)\](?:\.(.*))?$/;

/** Group definition issues by step index; issues not tied to a step go under -1. */
export function groupIssues(issues: readonly DefinitionIssue[]): Map<number, Array<DefinitionIssue & { field: string | null }>> {
  const map = new Map<number, Array<DefinitionIssue & { field: string | null }>>();
  for (const issue of issues) {
    const m = STEP_PATH.exec(issue.path);
    const index = m ? Number(m[1]) : -1;
    const field = m?.[2] ?? null;
    const list = map.get(index) ?? [];
    list.push({ ...issue, field });
    map.set(index, list);
  }
  return map;
}
