import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_REGISTRY,
  canonicalJson,
  canTransitionExecution,
  hasPermission,
  PERMISSIONS,
  validateWorkflowDefinition,
  effectiveApprovalRequired,
  findActivity,
  DEFINITION_LIMITS,
  DRAFT_REVISION_CONFLICT,
  discardDraftQuerySchema,
  draftRevisionConflictDetailsSchema,
  draftRevisionSchema,
  publishVersionRequestSchema,
  saveDraftRequestSchema,
  type ApiErrorBody,
  type WorkflowVersionDto,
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

  it('grants the dedicated execution:reconcile permission to Owners only (L4.5)', () => {
    expect(hasPermission('OWNER', 'execution:reconcile')).toBe(true);
    expect(hasPermission('OPERATOR', 'execution:reconcile')).toBe(false);
    // Independent of cancellation: it is its own permission, not derived from execution:cancel.
    expect(PERMISSIONS.filter((p) => p === 'execution:reconcile')).toHaveLength(1);
    expect(hasPermission('OPERATOR', 'execution:cancel')).toBe(false);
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

  it('covers a parsed __proto__ key, so a signature over the canonical form also covers it (F-01)', () => {
    const tampered = JSON.parse('{"input":{"text":"x","__proto__":{"evil":1}}}') as unknown;
    const original = JSON.parse('{"input":{"text":"x"}}') as unknown;
    expect(canonicalJson(tampered)).not.toBe(canonicalJson(original));
    expect(canonicalJson(tampered)).toBe('{"input":{"__proto__":{"evil":1},"text":"x"}}');
    // The canonical form never changes the prototype of the rebuilt object.
    expect(canonicalJson(JSON.parse('{"__proto__":{"polluted":true}}'))).toBe('{"__proto__":{"polluted":true}}');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  // Security re-review: every key that can arrive in a parsed envelope is covered, in one canonical form.
  it('covers constructor and prototype keys at any depth, in objects and arrays', () => {
    const parsed = JSON.parse('{"a":[{"constructor":{"prototype":{"x":1}}},null],"prototype":2}') as unknown;
    expect(canonicalJson(parsed)).toBe('{"a":[{"constructor":{"prototype":{"x":1}}},null],"prototype":2}');
    expect(canonicalJson(parsed)).not.toBe(canonicalJson(JSON.parse('{"a":[{},null],"prototype":2}')));
  });

  it('is deterministic for unicode keys and values, numbers and nulls (signer and verifier agree after JSON transport)', () => {
    const value = { é: 'ü', e: '\u{1F600}', z: [1e21, -0, 0.1, 5e-324, null], lone: '\ud800', 'a\u0000b': true };
    const once = canonicalJson(value);
    expect(canonicalJson(JSON.parse(JSON.stringify(value)))).toBe(once);
    expect(canonicalJson(JSON.parse(once))).toBe(once);
    // Lone surrogates are escaped, so the UTF-8 bytes that are signed are well defined.
    expect(once).toContain('\\ud800');
  });

  it('keeps the last of duplicate keys exactly as JSON.parse does (one parsed value, one canonical form)', () => {
    expect(canonicalJson(JSON.parse('{"a":1,"a":2}'))).toBe('{"a":2}');
  });

  it('refuses non-JSON objects instead of signing a form that differs from what is sent', () => {
    expect(() => canonicalJson({ when: new Date(0) })).toThrow(TypeError);
    expect(() => canonicalJson([new Map([['a', 1]])])).toThrow(TypeError);
    expect(canonicalJson(Object.assign(Object.create(null) as object, { b: 1, a: 2 }))).toBe('{"a":2,"b":1}');
  });
});

describe('draft revision contracts', () => {
  const DRAFT = '11111111-1111-4111-8111-111111111111';
  const definition = { steps: [logStep('a')] };

  it('accepts revisions from 1 to the int4 maximum only', () => {
    for (const ok of [1, 2, 2_147_483_647]) expect(draftRevisionSchema.safeParse(ok).success).toBe(true);
    for (const bad of [0, -1, 1.5, 2_147_483_648, '1', null, undefined]) expect(draftRevisionSchema.safeParse(bad).success).toBe(false);
  });

  it('save requires draftId and expectedRevision together (or both null for a first draft)', () => {
    expect(saveDraftRequestSchema.parse({ definition, draftId: DRAFT, expectedRevision: 3 })).toEqual({ definition, draftId: DRAFT, expectedRevision: 3 });
    expect(saveDraftRequestSchema.safeParse({ definition, draftId: null, expectedRevision: null }).success).toBe(true);
    expect(saveDraftRequestSchema.safeParse({ definition }).success).toBe(false);
    expect(saveDraftRequestSchema.safeParse({ definition, draftId: DRAFT, expectedRevision: null }).success).toBe(false);
    expect(saveDraftRequestSchema.safeParse({ definition, draftId: null, expectedRevision: 1 }).success).toBe(false);
    expect(saveDraftRequestSchema.safeParse({ definition, draftId: DRAFT, expectedRevision: 1, revision: 9 }).success).toBe(false);
  });

  it('publish requires the reviewed draftId and revision', () => {
    expect(publishVersionRequestSchema.safeParse({ draftId: DRAFT, expectedRevision: 2 }).success).toBe(true);
    expect(publishVersionRequestSchema.safeParse({ draftId: DRAFT, expectedRevision: 2, changeNote: 'ok' }).success).toBe(true);
    expect(publishVersionRequestSchema.safeParse({ draftId: DRAFT }).success).toBe(false);
    expect(publishVersionRequestSchema.safeParse({ draftId: DRAFT, expectedRevision: 2, versionNumber: 5 }).success).toBe(false);
  });

  it('discard names the draft id and revision (query strings are coerced)', () => {
    expect(discardDraftQuerySchema.parse({ draftId: DRAFT, expectedRevision: '4' })).toEqual({ draftId: DRAFT, expectedRevision: 4 });
    expect(discardDraftQuerySchema.safeParse({ draftId: DRAFT }).success).toBe(false);
    expect(discardDraftQuerySchema.safeParse({ draftId: DRAFT, expectedRevision: '0' }).success).toBe(false);
    expect(discardDraftQuerySchema.safeParse({ draftId: DRAFT, expectedRevision: '1.5' }).success).toBe(false);
    expect(discardDraftQuerySchema.safeParse({ draftId: DRAFT, expectedRevision: 'abc' }).success).toBe(false);
    expect(discardDraftQuerySchema.safeParse({ draftId: DRAFT, expectedRevision: '' }).success).toBe(false);
    expect(discardDraftQuerySchema.safeParse({ draftId: DRAFT, expectedRevision: '2', force: 'true' }).success).toBe(false);
  });

  it('describes the 409 conflict body', () => {
    const body: ApiErrorBody = {
      statusCode: 409,
      code: DRAFT_REVISION_CONFLICT,
      message: 'The draft was changed by someone else and is now at revision 4.',
      details: { expectedDraftId: DRAFT, expectedRevision: 3, currentDraftId: DRAFT, currentRevision: 4 },
    };
    expect(DRAFT_REVISION_CONFLICT).toBe('DRAFT_REVISION_CONFLICT');
    expect(draftRevisionConflictDetailsSchema.safeParse(body.details).success).toBe(true);
    // A draft that no longer exists is reported with null current fields.
    expect(
      draftRevisionConflictDetailsSchema.safeParse({ expectedDraftId: DRAFT, expectedRevision: 3, currentDraftId: null, currentRevision: null }).success,
    ).toBe(true);
    // Strict: no extra fields (e.g. draft content) may appear in the details.
    expect(
      draftRevisionConflictDetailsSchema.safeParse({ ...(body.details as object), definition }).success,
    ).toBe(false);
    expect(draftRevisionConflictDetailsSchema.safeParse({ expectedRevision: 3 }).success).toBe(false);
  });

  it('carries the revision on version responses', () => {
    const dto: WorkflowVersionDto = {
      id: DRAFT,
      workflowId: DRAFT,
      status: 'DRAFT',
      versionNumber: null,
      revision: 1,
      definition,
      registryVersion: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      createdBy: DRAFT,
      publishedAt: null,
      publishedBy: null,
      changeNote: null,
    };
    expect(draftRevisionSchema.safeParse(dto.revision).success).toBe(true);
  });
});
