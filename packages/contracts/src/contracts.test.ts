import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_REGISTRY,
  canonicalJson,
  canTransitionExecution,
  hasPermission,
  validateWorkflowDefinition,
  effectiveApprovalRequired,
  findActivity,
  DEFINITION_LIMITS,
} from './index';

const logStep = (id: string) => ({
  id,
  name: `Log ${id}`,
  activityType: 'core.log-message',
  activityVersion: 1,
  inputs: { message: 'hello' },
});

describe('permissions', () => {
  it('gives Owners every permission and Operators only read/start', () => {
    expect(hasPermission('OWNER', 'execution:approve')).toBe(true);
    expect(hasPermission('OPERATOR', 'execution:approve')).toBe(false);
    expect(hasPermission('OPERATOR', 'execution:start')).toBe(true);
    expect(hasPermission('OPERATOR', 'member:manage')).toBe(false);
    expect(hasPermission('OPERATOR', 'audit:read')).toBe(false);
  });
});

describe('execution state machine', () => {
  it('allows documented transitions only', () => {
    expect(canTransitionExecution('QUEUED', 'RUNNING')).toBe(true);
    expect(canTransitionExecution('RUNNING', 'WAITING_FOR_APPROVAL')).toBe(true);
    expect(canTransitionExecution('WAITING_FOR_APPROVAL', 'RUNNING')).toBe(true);
    expect(canTransitionExecution('COMPLETED', 'RUNNING')).toBe(false);
    expect(canTransitionExecution('FAILED', 'QUEUED')).toBe(false);
    expect(canTransitionExecution('CANCELLED', 'CANCELLING')).toBe(false);
  });
});

describe('workflow definition validation', () => {
  it('accepts a valid sequential definition', () => {
    expect(validateWorkflowDefinition({ steps: [logStep('a'), logStep('b')] })).toEqual({ valid: true, issues: [] });
  });

  it('rejects an empty workflow', () => {
    const r = validateWorkflowDefinition({ steps: [] });
    expect(r.valid).toBe(false);
    expect(r.issues[0]?.code).toBe('EMPTY_WORKFLOW');
  });

  it('rejects duplicate step ids', () => {
    const r = validateWorkflowDefinition({ steps: [logStep('a'), logStep('a')] });
    expect(r.issues.map((i) => i.code)).toContain('DUPLICATE_STEP_ID');
  });

  it('rejects unknown activities and wrong versions', () => {
    const r = validateWorkflowDefinition({ steps: [{ ...logStep('a'), activityType: 'shell.exec' }, { ...logStep('b'), activityVersion: 99 }] });
    expect(r.issues.filter((i) => i.code === 'UNKNOWN_ACTIVITY')).toHaveLength(2);
  });

  it('rejects unavailable activities', () => {
    const r = validateWorkflowDefinition({
      steps: [{ id: 'u', name: 'Check', activityType: 'http.check-url', activityVersion: 1, inputs: { url: 'https://example.com' } }],
    });
    expect(r.issues.map((i) => i.code)).toContain('ACTIVITY_UNAVAILABLE');
  });

  it('rejects invalid and missing inputs', () => {
    const r = validateWorkflowDefinition({
      steps: [
        { id: 'w', name: 'Wait', activityType: 'core.wait', activityVersion: 1, inputs: { seconds: 0 } },
        { id: 'x', name: 'Log', activityType: 'core.log-message', activityVersion: 1, inputs: {} },
        { id: 'y', name: 'Log', activityType: 'core.log-message', activityVersion: 1, inputs: { message: 'm', extra: 1 } },
      ],
    });
    expect(r.issues.filter((i) => i.code === 'INVALID_INPUT').length).toBeGreaterThanOrEqual(3);
    expect(r.issues.some((i) => i.path.startsWith('steps[0].inputs'))).toBe(true);
  });

  it('rejects removing a Registry approval minimum (ADR-008) but allows adding approval', () => {
    const deploy = {
      id: 'd',
      name: 'Deploy',
      activityType: 'release.simulated-deploy',
      activityVersion: 1,
      inputs: { environment: 'staging', version: 'v1' },
    };
    expect(validateWorkflowDefinition({ steps: [{ ...deploy, requiresApproval: false }] }).issues[0]?.code).toBe('APPROVAL_WEAKENED');
    expect(validateWorkflowDefinition({ steps: [deploy] }).valid).toBe(true);
    expect(validateWorkflowDefinition({ steps: [{ ...logStep('a'), requiresApproval: true }] }).valid).toBe(true);
    const act = findActivity('release.simulated-deploy', 1)!;
    expect(effectiveApprovalRequired({ requiresApproval: undefined }, act)).toBe(true);
  });

  it('rejects malformed shapes, dependsOn and invalid step ids', () => {
    expect(validateWorkflowDefinition({ steps: [{ ...logStep('a'), dependsOn: ['b'] }] }).valid).toBe(false);
    expect(validateWorkflowDefinition({ steps: [logStep('Bad Id')] }).issues[0]?.code).toBe('INVALID_SHAPE');
    expect(validateWorkflowDefinition(null).valid).toBe(false);
    expect(validateWorkflowDefinition({ steps: [], version: 3 }).valid).toBe(false);
  });

  it('enforces the step limit', () => {
    const steps = Array.from({ length: DEFINITION_LIMITS.maxSteps + 1 }, (_, i) => logStep(`s${i}`));
    expect(validateWorkflowDefinition({ steps }).valid).toBe(false);
  });
});

describe('activity registry', () => {
  it('has unique type@version entries and no shell activities', () => {
    const keys = ACTIVITY_REGISTRY.map((a) => `${a.type}@${a.version}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.some((k) => /shell|exec|command/i.test(k))).toBe(false);
  });

  it('marks the deployment activity as simulated, high risk and approval-required', () => {
    const a = findActivity('release.simulated-deploy', 1)!;
    expect(a.simulated).toBe(true);
    expect(a.risk).toBe('high');
    expect(a.approvalRequired).toBe(true);
  });
});

describe('canonicalJson', () => {
  it('is independent of key order and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 1, e: 2 }] }, u: undefined })).toBe(
      '{"a":{"c":[3,{"e":2,"f":1}],"d":2},"b":1}',
    );
  });
});
