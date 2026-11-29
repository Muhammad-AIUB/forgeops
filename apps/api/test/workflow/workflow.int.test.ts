import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CSRF_HEADER,
  REGISTRY_VERSION,
  type DefinitionValidationDto,
  type Page,
  type ProjectDto,
  type WorkflowDefinition,
  type WorkflowDetailDto,
  type WorkflowSummaryDto,
  type WorkflowVersionDto,
} from '@forgeops/contracts';
import { WorkflowPublicService } from '../../src/modules/workflow/workflow-public.service';
import { anonymous, createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';

const BASE = '/api/v1/workflows';
const MISSING = '00000000-0000-4000-8000-000000000000';

const logStep = (id = 'log', message = 'hello') => ({
  id,
  name: `Step ${id}`,
  activityType: 'core.log-message',
  activityVersion: 1,
  inputs: { message },
});
const VALID: WorkflowDefinition = { steps: [logStep('first'), { ...logStep('wait'), activityType: 'core.wait', inputs: { seconds: 2 } }] };

describe('Features 05/06 — workflow management', () => {
  let ctx: TestContext;
  let owner: Session;
  let operator: Session;

  beforeAll(async () => {
    ctx = await startTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.pool);
    await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER', displayName: 'Olivia Owner' });
    await createUser(ctx.pool, { email: 'operator@example.test', role: 'OPERATOR', displayName: 'Oscar Operator' });
    owner = await login(ctx.app, 'owner@example.test');
    operator = await login(ctx.app, 'operator@example.test');
  });

  // ---------- helpers ----------
  async function createProject(slug: string, archived = false): Promise<ProjectDto> {
    const res = await owner.agent.post('/api/v1/projects').set(CSRF_HEADER, owner.csrf).send({ name: `Project ${slug}`, slug });
    expect(res.status).toBe(201);
    if (archived) await owner.agent.post(`/api/v1/projects/${res.body.id}/archive`).set(CSRF_HEADER, owner.csrf).expect(200);
    return res.body as ProjectDto;
  }
  async function createWorkflow(body: Record<string, unknown> = { name: 'Release' }): Promise<WorkflowDetailDto> {
    const res = await owner.agent.post(BASE).set(CSRF_HEADER, owner.csrf).send(body);
    expect(res.status).toBe(201);
    return res.body as WorkflowDetailDto;
  }
  function saveDraft(id: string, definition: unknown) {
    return owner.agent.put(`${BASE}/${id}/draft`).set(CSRF_HEADER, owner.csrf).send({ definition });
  }
  function publish(id: string, draftId: string, changeNote?: string) {
    return owner.agent.post(`${BASE}/${id}/versions`).set(CSRF_HEADER, owner.csrf).send({ draftId, ...(changeNote ? { changeNote } : {}) });
  }
  function validate(id: string, body: Record<string, unknown> = {}) {
    return owner.agent.post(`${BASE}/${id}/draft/validate`).set(CSRF_HEADER, owner.csrf).send(body);
  }
  async function saveAndPublish(id: string, definition: WorkflowDefinition = VALID): Promise<WorkflowVersionDto> {
    const draft = await saveDraft(id, definition);
    expect(draft.status).toBe(200);
    const res = await publish(id, draft.body.id);
    expect(res.status).toBe(201);
    return res.body as WorkflowVersionDto;
  }
  async function auditActions(targetId: string): Promise<string[]> {
    const { rows } = await ctx.pool.query(`select action from audit_events where target_id = $1 order by occurred_at, action`, [targetId]);
    return rows.map((r) => r.action as string);
  }

  // ---------- create / read ----------
  it('creates a workflow with an empty draft and resolves the project name', async () => {
    const project = await createProject('payments');
    const wf = await createWorkflow({ name: 'Deploy', description: 'Ships it', projectId: project.id });
    expect(wf).toMatchObject({
      name: 'Deploy',
      description: 'Ships it',
      projectId: project.id,
      projectName: 'Project payments',
      archived: false,
      hasDraft: true,
      stepCount: 0,
      latestPublishedVersionId: null,
      latestPublishedVersionNumber: null,
      latestPublished: null,
      createdBy: owner.me.id,
    });
    expect(wf.draft).toMatchObject({ status: 'DRAFT', versionNumber: null, definition: { steps: [] }, registryVersion: null, publishedAt: null });
    const got = await operator.agent.get(`${BASE}/${wf.id}`).expect(200);
    expect(got.body).toEqual(wf);
    expect(await auditActions(wf.id)).toEqual(['workflow.created']);
  });

  it('rejects archived, unknown and malformed project ids on create', async () => {
    const archived = await createProject('old', true);
    const a = await owner.agent.post(BASE).set(CSRF_HEADER, owner.csrf).send({ name: 'W', projectId: archived.id });
    expect(a.status).toBe(400);
    expect(a.body.code).toBe('INVALID_PROJECT');
    const u = await owner.agent.post(BASE).set(CSRF_HEADER, owner.csrf).send({ name: 'W', projectId: MISSING });
    expect(u.body.code).toBe('INVALID_PROJECT');
    const m = await owner.agent.post(BASE).set(CSRF_HEADER, owner.csrf).send({ name: 'W', projectId: 'nope' });
    expect(m.body.code).toBe('VALIDATION_FAILED');
    const { rows } = await ctx.pool.query('select count(*)::int as n from workflows');
    expect(rows[0].n).toBe(0);
  });

  it.each([
    ['empty name', { name: '   ' }],
    ['very long name', { name: 'n'.repeat(121) }],
    ['very long description', { name: 'ok', description: 'd'.repeat(2001) }],
    ['unknown field', { name: 'ok', versionNumber: 3 }],
  ])('rejects invalid create input: %s', async (_l, body) => {
    const res = await owner.agent.post(BASE).set(CSRF_HEADER, owner.csrf).send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
  });

  // ---------- drafts ----------
  it('saves incomplete drafts but rejects malformed ones', async () => {
    const wf = await createWorkflow();
    const incomplete = await saveDraft(wf.id, { steps: [{ ...logStep('a'), inputs: {} }, { ...logStep('a'), activityType: 'nope.unknown' }] });
    expect(incomplete.status).toBe(200);
    expect(incomplete.body.id).toBe(wf.draft!.id);
    expect(incomplete.body.definition.steps).toHaveLength(2);

    const malformed = [
      { steps: [{ ...logStep('Bad Id') }] },
      { steps: [{ ...logStep('a'), extra: true }] },
      { steps: [{ ...logStep('a'), activityVersion: 0 }] },
      { steps: Array.from({ length: 51 }, (_, i) => logStep(`s${i}`)) },
      { steps: [], dependsOn: [] },
      { steps: [{ ...logStep('a'), name: 'n'.repeat(121) }] },
    ];
    for (const def of malformed) {
      const res = await saveDraft(wf.id, def);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_FAILED');
    }
    const missingBody = await owner.agent.put(`${BASE}/${wf.id}/draft`).set(CSRF_HEADER, owner.csrf).send({});
    expect(missingBody.status).toBe(400);

    const detail = (await owner.agent.get(`${BASE}/${wf.id}`).expect(200)).body as WorkflowDetailDto;
    expect(detail.stepCount).toBe(2);
    expect(await auditActions(wf.id)).toEqual(['workflow.created', 'workflow.draft_saved']);
  });

  it('rejects drafts larger than the definition size limit', async () => {
    const wf = await createWorkflow();
    const big = Array.from({ length: 50 }, (_, i) => ({ ...logStep(`s${i}`), inputs: { message: 'x'.repeat(6000) } }));
    const res = await saveDraft(wf.id, { steps: big });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('DEFINITION_TOO_LARGE');
  });

  it('validates with the full validator and reports each issue type', async () => {
    const wf = await createWorkflow();
    const empty = (await validate(wf.id).expect(200)).body as DefinitionValidationDto;
    expect(empty).toEqual({ valid: false, issues: [expect.objectContaining({ code: 'EMPTY_WORKFLOW' })] });

    await saveDraft(wf.id, {
      steps: [
        logStep('dup'),
        logStep('dup'),
        { ...logStep('ghost'), activityType: 'core.ghost' },
        { ...logStep('net'), activityType: 'http.check-url', inputs: { url: 'https://example.test' } },
        { ...logStep('bad-input'), activityType: 'core.wait', inputs: { seconds: 301 } },
        {
          ...logStep('deploy'),
          activityType: 'release.simulated-deploy',
          inputs: { environment: 'staging', version: 'v1' },
          requiresApproval: false,
        },
        { ...logStep('old'), activityVersion: 99 },
      ],
    }).expect(200);
    const res = (await validate(wf.id).expect(200)).body as DefinitionValidationDto;
    expect(res.valid).toBe(false);
    const codes = res.issues.map((i) => `${i.path}:${i.code}`);
    expect(codes).toEqual(
      expect.arrayContaining([
        'steps[1].id:DUPLICATE_STEP_ID',
        'steps[2].activityType:UNKNOWN_ACTIVITY',
        'steps[3].activityType:ACTIVITY_UNAVAILABLE',
        'steps[4].inputs.seconds:INVALID_INPUT',
        'steps[5].requiresApproval:APPROVAL_WEAKENED',
        'steps[6].activityType:UNKNOWN_ACTIVITY',
      ]),
    );

    // Unsaved builder content can be validated without saving it.
    const candidate = (await validate(wf.id, { definition: VALID }).expect(200)).body as DefinitionValidationDto;
    expect(candidate).toEqual({ valid: true, issues: [] });
    const shape = (await validate(wf.id, { definition: { steps: 'x' } }).expect(200)).body as DefinitionValidationDto;
    expect(shape.issues[0]!.code).toBe('INVALID_SHAPE');
    // Adding approval to an approval-required activity is fine; adding it to a low-risk one too.
    const addApproval = (
      await validate(wf.id, {
        definition: { steps: [{ ...logStep('x'), requiresApproval: true }, { ...logStep('d'), activityType: 'release.simulated-deploy', inputs: { environment: 'production', version: '1.0.0' }, requiresApproval: true }] },
      }).expect(200)
    ).body as DefinitionValidationDto;
    expect(addApproval.valid).toBe(true);
    await validate(wf.id, { other: 1 }).expect(400);
  });

  it('discards the draft and then reports NO_DRAFT', async () => {
    const wf = await createWorkflow();
    await owner.agent.delete(`${BASE}/${wf.id}/draft`).set(CSRF_HEADER, owner.csrf).expect(204);
    const detail = (await owner.agent.get(`${BASE}/${wf.id}`).expect(200)).body as WorkflowDetailDto;
    expect(detail.draft).toBeNull();
    expect(detail.hasDraft).toBe(false);
    const again = await owner.agent.delete(`${BASE}/${wf.id}/draft`).set(CSRF_HEADER, owner.csrf);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('NO_DRAFT');
    expect((await validate(wf.id)).body.code).toBe('NO_DRAFT');
    const pub = await publish(wf.id, wf.draft!.id);
    expect(pub.status).toBe(409);
    expect(pub.body.code).toBe('NO_DRAFT');
    // A new save creates a new draft.
    const saved = await saveDraft(wf.id, VALID);
    expect(saved.status).toBe(200);
    expect(saved.body.id).not.toBe(wf.draft!.id);
    expect(await auditActions(wf.id)).toEqual(['workflow.created', 'workflow.draft_discarded', 'workflow.draft_saved']);
  });

  // ---------- publish ----------
  it('rejects publishing an empty or invalid workflow with 422 and keeps the draft', async () => {
    const wf = await createWorkflow();
    const res = await publish(wf.id, wf.draft!.id);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('INVALID_DEFINITION');
    expect(res.body.details.issues[0].code).toBe('EMPTY_WORKFLOW');

    await saveDraft(wf.id, { steps: [logStep('a'), logStep('a')] }).expect(200);
    const dup = await publish(wf.id, wf.draft!.id);
    expect(dup.status).toBe(422);
    expect(dup.body.details.issues.map((i: { code: string }) => i.code)).toContain('DUPLICATE_STEP_ID');

    await saveDraft(wf.id, { steps: [{ ...logStep('d'), activityType: 'release.simulated-deploy', inputs: { environment: 'staging', version: 'v1' }, requiresApproval: false }] }).expect(200);
    const weakened = await publish(wf.id, wf.draft!.id);
    expect(weakened.status).toBe(422);
    expect(weakened.body.details.issues.map((i: { code: string }) => i.code)).toEqual(['APPROVAL_WEAKENED']);

    const { rows } = await ctx.pool.query(`select status from workflow_versions where workflow_id = $1`, [wf.id]);
    expect(rows).toEqual([{ status: 'DRAFT' }]);
  });

  it('publishes versions 1, 2, 3 in order with server-assigned numbers and the registry version', async () => {
    const wf = await createWorkflow();
    const v1 = await saveAndPublish(wf.id);
    expect(v1).toMatchObject({
      id: wf.draft!.id,
      status: 'PUBLISHED',
      versionNumber: 1,
      registryVersion: REGISTRY_VERSION,
      publishedBy: owner.me.id,
      definition: VALID,
    });
    expect(v1.publishedAt).not.toBeNull();

    const afterPublish = (await owner.agent.get(`${BASE}/${wf.id}`).expect(200)).body as WorkflowDetailDto;
    expect(afterPublish).toMatchObject({ hasDraft: false, draft: null, latestPublishedVersionNumber: 1, latestPublishedVersionId: v1.id, stepCount: 2 });

    const v2 = await saveAndPublish(wf.id, { steps: [logStep('only')] });
    const draft3 = await saveDraft(wf.id, { steps: [logStep('a'), logStep('b'), logStep('c')] });
    const v3 = await publish(wf.id, draft3.body.id, 'Third release');
    expect(v3.status).toBe(201);
    expect([v1.versionNumber, v2.versionNumber, v3.body.versionNumber]).toEqual([1, 2, 3]);
    expect(v3.body.changeNote).toBe('Third release');

    const { rows } = await ctx.pool.query(
      `select metadata->>'versionNumber' as n from audit_events where action = 'workflow.published' and target_id = $1 order by occurred_at`,
      [wf.id],
    );
    expect(rows.map((r) => r.n)).toEqual(['1', '2', '3']);

    // A client cannot choose a version number.
    const forged = await owner.agent.post(`${BASE}/${wf.id}/versions`).set(CSRF_HEADER, owner.csrf).send({ draftId: draft3.body.id, versionNumber: 10 });
    expect(forged.status).toBe(400);
  });

  it('rejects publishing with a stale draftId (409 DRAFT_CHANGED)', async () => {
    const wf = await createWorkflow();
    const v1 = await saveAndPublish(wf.id);
    const newDraft = await saveDraft(wf.id, VALID);
    // The user reviewed the old draft id (now published) — must not publish the new draft blindly.
    const stale = await publish(wf.id, v1.id);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('DRAFT_CHANGED');
    expect(stale.body.details.currentDraftId).toBe(newDraft.body.id);
    const random = await publish(wf.id, MISSING);
    expect(random.body.code).toBe('DRAFT_CHANGED');
    const malformed = await publish(wf.id, 'not-a-uuid');
    expect(malformed.status).toBe(400);
  });

  it('publishes a draft exactly once under concurrent requests', async () => {
    const wf = await createWorkflow();
    const draft = await saveDraft(wf.id, VALID);
    const results = await Promise.all([1, 2, 3, 4].map(() => publish(wf.id, draft.body.id)));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409]);
    for (const r of results.filter((x) => x.status === 409)) expect(r.body.code).toBe('NO_DRAFT');
    const { rows } = await ctx.pool.query(`select status, version_number from workflow_versions where workflow_id = $1`, [wf.id]);
    expect(rows).toEqual([{ status: 'PUBLISHED', version_number: 1 }]);
  });

  it('numbers versions per workflow independently', async () => {
    const a = await createWorkflow({ name: 'A' });
    const b = await createWorkflow({ name: 'B' });
    await saveAndPublish(a.id);
    await saveAndPublish(a.id);
    const b1 = await saveAndPublish(b.id);
    expect(b1.versionNumber).toBe(1);
    const { rows } = await ctx.pool.query(`select version_number from workflow_versions where workflow_id = $1 order by version_number`, [a.id]);
    expect(rows.map((r) => r.version_number)).toEqual([1, 2]);
  });

  it('keeps published versions immutable (database trigger) and edits create a new draft', async () => {
    const wf = await createWorkflow();
    const v1 = await saveAndPublish(wf.id);
    await expect(ctx.pool.query(`update workflow_versions set definition = '{"steps":[]}' where id = $1`, [v1.id])).rejects.toThrow(/immutable/);
    await expect(ctx.pool.query(`update workflow_versions set status = 'DRAFT', version_number = null where id = $1`, [v1.id])).rejects.toThrow(/immutable/);
    await expect(ctx.pool.query(`delete from workflow_versions where id = $1`, [v1.id])).rejects.toThrow(/immutable/);

    const edit = await saveDraft(wf.id, { steps: [logStep('changed', 'new message')] });
    expect(edit.status).toBe(200);
    expect(edit.body.id).not.toBe(v1.id);
    expect(edit.body.status).toBe('DRAFT');

    const old = (await owner.agent.get(`${BASE}/${wf.id}/versions/${v1.id}`).expect(200)).body as WorkflowVersionDto;
    expect(old).toEqual(v1);
    const second = await saveDraft(wf.id, { steps: [logStep('changed', 'again')] });
    expect(second.body.id).toBe(edit.body.id);
    expect((await owner.agent.get(`${BASE}/${wf.id}/versions/${v1.id}`)).body).toEqual(v1);
  });

  it('lists versions with the draft first, then published newest first', async () => {
    const wf = await createWorkflow();
    const v1 = await saveAndPublish(wf.id);
    const v2 = await saveAndPublish(wf.id);
    const draft = await saveDraft(wf.id, VALID);
    const page = (await operator.agent.get(`${BASE}/${wf.id}/versions`).expect(200)).body as Page<WorkflowVersionDto>;
    expect(page.total).toBe(3);
    expect(page.items.map((v) => v.id)).toEqual([draft.body.id, v2.id, v1.id]);
    const p2 = (await operator.agent.get(`${BASE}/${wf.id}/versions?page=2&pageSize=2`).expect(200)).body as Page<WorkflowVersionDto>;
    expect(p2.items.map((v) => v.id)).toEqual([v1.id]);

    const other = await createWorkflow({ name: 'Other' });
    const cross = await operator.agent.get(`${BASE}/${other.id}/versions/${v1.id}`);
    expect(cross.status).toBe(404);
    expect(cross.body.code).toBe('WORKFLOW_VERSION_NOT_FOUND');
    await operator.agent.get(`${BASE}/${wf.id}/versions/not-a-uuid`).expect(404);
    await operator.agent.get(`${BASE}/${MISSING}/versions`).expect(404);
  });

  // ---------- resolvePublishedVersion (Execution's public interface) ----------
  it('resolvePublishedVersion pins only published versions of the same, non-archived workflow', async () => {
    const svc = ctx.app.get(WorkflowPublicService);
    const wf = await createWorkflow();
    const v1 = await saveAndPublish(wf.id);
    const draft = await saveDraft(wf.id, VALID);
    const other = await createWorkflow({ name: 'Other' });

    await expect(svc.resolvePublishedVersion(wf.id, v1.id)).resolves.toMatchObject({
      workflowId: wf.id,
      versionId: v1.id,
      versionNumber: 1,
      registryVersion: REGISTRY_VERSION,
      definition: VALID,
    });
    await expect(svc.resolvePublishedVersion(wf.id, draft.body.id)).rejects.toMatchObject({ code: 'INVALID_WORKFLOW_VERSION' });
    await expect(svc.resolvePublishedVersion(other.id, v1.id)).rejects.toMatchObject({ code: 'INVALID_WORKFLOW_VERSION' });
    await expect(svc.resolvePublishedVersion(wf.id, MISSING)).rejects.toMatchObject({ code: 'INVALID_WORKFLOW_VERSION' });
    await expect(svc.resolvePublishedVersion(MISSING, v1.id)).rejects.toMatchObject({ code: 'WORKFLOW_NOT_FOUND' });

    await owner.agent.post(`${BASE}/${wf.id}/archive`).set(CSRF_HEADER, owner.csrf).expect(200);
    await expect(svc.resolvePublishedVersion(wf.id, v1.id)).rejects.toMatchObject({ code: 'WORKFLOW_ARCHIVED' });
    expect((await svc.getWorkflowRefs([wf.id])).get(wf.id)).toMatchObject({ archived: true });
    expect(await svc.countWorkflows()).toEqual({ total: 2, active: 1, archived: 1 });
  });

  // ---------- metadata / archive / duplicate ----------
  it('updates metadata and validates project reassignment', async () => {
    const p1 = await createProject('one');
    const archived = await createProject('gone', true);
    const wf = await createWorkflow({ name: 'Meta', projectId: p1.id });
    const res = await owner.agent.patch(`${BASE}/${wf.id}`).set(CSRF_HEADER, owner.csrf).send({ name: 'Renamed', description: 'New', projectId: null });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'Renamed', description: 'New', projectId: null, projectName: null });

    const bad = await owner.agent.patch(`${BASE}/${wf.id}`).set(CSRF_HEADER, owner.csrf).send({ projectId: archived.id });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVALID_PROJECT');
    await owner.agent.patch(`${BASE}/${wf.id}`).set(CSRF_HEADER, owner.csrf).send({ name: 'x'.repeat(121) }).expect(400);

    // A workflow keeps its project when the project is archived later; it still shows the name.
    await owner.agent.patch(`${BASE}/${wf.id}`).set(CSRF_HEADER, owner.csrf).send({ projectId: p1.id }).expect(200);
    await owner.agent.post(`/api/v1/projects/${p1.id}/archive`).set(CSRF_HEADER, owner.csrf).expect(200);
    const kept = await owner.agent.patch(`${BASE}/${wf.id}`).set(CSRF_HEADER, owner.csrf).send({ name: 'Still here' });
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject({ projectId: p1.id, projectName: 'Project one' });

    const { rows } = await ctx.pool.query(`select metadata from audit_events where action = 'workflow.updated' and target_id = $1 order by occurred_at`, [wf.id]);
    expect(rows[0].metadata.fields).toEqual(['name', 'description', 'projectId']);
  });

  it('archives a workflow: versions stay readable, edits are rejected, archive is idempotent', async () => {
    const wf = await createWorkflow();
    const v1 = await saveAndPublish(wf.id);
    await saveDraft(wf.id, VALID).expect(200);
    const res = await owner.agent.post(`${BASE}/${wf.id}/archive`).set(CSRF_HEADER, owner.csrf);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ archived: true, latestPublishedVersionId: v1.id, hasDraft: true });
    await owner.agent.post(`${BASE}/${wf.id}/archive`).set(CSRF_HEADER, owner.csrf).expect(200);

    const blocked = [
      owner.agent.patch(`${BASE}/${wf.id}`).set(CSRF_HEADER, owner.csrf).send({ name: 'X' }),
      saveDraft(wf.id, VALID),
      owner.agent.delete(`${BASE}/${wf.id}/draft`).set(CSRF_HEADER, owner.csrf),
      publish(wf.id, res.body.draft.id),
    ];
    for (const r of await Promise.all(blocked)) {
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('WORKFLOW_ARCHIVED');
    }
    expect((await owner.agent.get(`${BASE}/${wf.id}/versions/${v1.id}`).expect(200)).body).toEqual(v1);
    expect(await auditActions(wf.id)).toEqual(['workflow.created', 'workflow.draft_saved', 'workflow.published', 'workflow.draft_saved', 'workflow.archived']);
  });

  it('duplicates a workflow from its draft, or from its latest published version', async () => {
    const project = await createProject('dup');
    const wf = await createWorkflow({ name: 'Source', description: 'Desc', projectId: project.id });
    await saveAndPublish(wf.id, { steps: [logStep('published')] });

    const fromPublished = await owner.agent.post(`${BASE}/${wf.id}/duplicate`).set(CSRF_HEADER, owner.csrf).send({ name: 'Copy A' });
    expect(fromPublished.status).toBe(201);
    expect(fromPublished.body).toMatchObject({ name: 'Copy A', description: 'Desc', projectId: project.id, hasDraft: true, latestPublished: null });
    expect(fromPublished.body.draft.definition).toEqual({ steps: [logStep('published')] });
    expect(fromPublished.body.id).not.toBe(wf.id);

    await saveDraft(wf.id, { steps: [logStep('draft-step')] }).expect(200);
    await owner.agent.post(`/api/v1/projects/${project.id}/archive`).set(CSRF_HEADER, owner.csrf).expect(200);
    await owner.agent.post(`${BASE}/${wf.id}/archive`).set(CSRF_HEADER, owner.csrf).expect(200);
    const fromDraft = await owner.agent.post(`${BASE}/${wf.id}/duplicate`).set(CSRF_HEADER, owner.csrf).send({ name: 'Copy B' });
    expect(fromDraft.status).toBe(201);
    expect(fromDraft.body.draft.definition).toEqual({ steps: [logStep('draft-step')] });
    // Archived project is not carried over; the copy is active even though the source is archived.
    expect(fromDraft.body).toMatchObject({ projectId: null, archived: false });

    const { rows } = await ctx.pool.query(`select metadata from audit_events where action = 'workflow.duplicated' and target_id = $1`, [fromDraft.body.id]);
    expect(rows[0].metadata).toMatchObject({ sourceWorkflowId: wf.id, name: 'Copy B' });

    await owner.agent.post(`${BASE}/${wf.id}/duplicate`).set(CSRF_HEADER, owner.csrf).send({}).expect(400);
    await owner.agent.post(`${BASE}/${wf.id}/duplicate`).set(CSRF_HEADER, owner.csrf).send({ name: 'n'.repeat(121) }).expect(400);
    await owner.agent.post(`${BASE}/${MISSING}/duplicate`).set(CSRF_HEADER, owner.csrf).send({ name: 'x' }).expect(404);
  });

  // ---------- listing ----------
  it('lists with project filter, search, archived filter, sort, pagination and summary fields', async () => {
    const project = await createProject('lst');
    const a = await createWorkflow({ name: 'Alpha deploy', projectId: project.id });
    const b = await createWorkflow({ name: 'beta checks' });
    const c = await createWorkflow({ name: 'Gamma_cleanup' });
    await saveAndPublish(a.id);
    await saveDraft(a.id, { steps: [logStep('x')] }).expect(200);
    await owner.agent.post(`${BASE}/${c.id}/archive`).set(CSRF_HEADER, owner.csrf).expect(200);

    const all = (await operator.agent.get(`${BASE}?archived=all&sort=name&order=asc`).expect(200)).body as Page<WorkflowSummaryDto>;
    expect(all.items.map((w) => w.name)).toEqual(['Alpha deploy', 'beta checks', 'Gamma_cleanup']);
    expect(all.items[0]).toMatchObject({
      projectName: 'Project lst',
      latestPublishedVersionNumber: 1,
      hasDraft: true,
      stepCount: 1,
    });
    expect(all.items[0]).not.toHaveProperty('draft');
    expect(all.items[1]).toMatchObject({ hasDraft: true, stepCount: 0, latestPublishedVersionId: null, projectName: null });

    const active = (await operator.agent.get(BASE).expect(200)).body as Page<WorkflowSummaryDto>;
    expect(active.items.map((w) => w.id).sort()).toEqual([a.id, b.id].sort());
    expect(active.items[0]!.id).toBe(a.id); // most recently updated first
    const archived = (await operator.agent.get(`${BASE}?archived=true`).expect(200)).body as Page<WorkflowSummaryDto>;
    expect(archived.items.map((w) => w.id)).toEqual([c.id]);
    const byProject = (await operator.agent.get(`${BASE}?projectId=${project.id}`).expect(200)).body as Page<WorkflowSummaryDto>;
    expect(byProject.items.map((w) => w.id)).toEqual([a.id]);
    const search = (await operator.agent.get(`${BASE}?q=CHECK`).expect(200)).body as Page<WorkflowSummaryDto>;
    expect(search.items.map((w) => w.id)).toEqual([b.id]);
    const underscore = (await operator.agent.get(`${BASE}?archived=all&q=_`).expect(200)).body as Page<WorkflowSummaryDto>;
    expect(underscore.items.map((w) => w.id)).toEqual([c.id]);
    const paged = (await operator.agent.get(`${BASE}?archived=all&sort=name&order=desc&page=2&pageSize=2`).expect(200)).body as Page<WorkflowSummaryDto>;
    expect(paged).toMatchObject({ page: 2, pageSize: 2, total: 3 });
    expect(paged.items.map((w) => w.name)).toEqual(['Alpha deploy']);

    await operator.agent.get(`${BASE}?projectId=nope`).expect(400);
    await operator.agent.get(`${BASE}?pageSize=0`).expect(400);
    await operator.agent.get(`${BASE}?order=sideways`).expect(400);
  });

  // ---------- security ----------
  it('allows Operators to read but forbids every change (403)', async () => {
    const wf = await createWorkflow();
    const v1 = await saveAndPublish(wf.id);
    await operator.agent.get(BASE).expect(200);
    await operator.agent.get(`${BASE}/${wf.id}`).expect(200);
    await operator.agent.get(`${BASE}/${wf.id}/versions`).expect(200);
    await operator.agent.get(`${BASE}/${wf.id}/versions/${v1.id}`).expect(200);
    const { agent, csrf } = operator;
    const attempts = [
      agent.post(BASE).set(CSRF_HEADER, csrf).send({ name: 'X' }),
      agent.patch(`${BASE}/${wf.id}`).set(CSRF_HEADER, csrf).send({ name: 'X' }),
      agent.post(`${BASE}/${wf.id}/archive`).set(CSRF_HEADER, csrf),
      agent.post(`${BASE}/${wf.id}/duplicate`).set(CSRF_HEADER, csrf).send({ name: 'X' }),
      agent.put(`${BASE}/${wf.id}/draft`).set(CSRF_HEADER, csrf).send({ definition: VALID }),
      agent.delete(`${BASE}/${wf.id}/draft`).set(CSRF_HEADER, csrf),
      agent.post(`${BASE}/${wf.id}/draft/validate`).set(CSRF_HEADER, csrf).send({}),
      agent.post(`${BASE}/${wf.id}/versions`).set(CSRF_HEADER, csrf).send({ draftId: v1.id }),
    ];
    for (const r of await Promise.all(attempts)) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('FORBIDDEN');
    }
    const { rows } = await ctx.pool.query('select count(*)::int as n from workflows');
    expect(rows[0].n).toBe(1);
  });

  it('rejects unauthenticated requests (401) and state changes without CSRF (403)', async () => {
    const wf = await createWorkflow();
    const http = request(ctx.app.getHttpServer());
    for (const path of [BASE, `${BASE}/${wf.id}`, `${BASE}/${wf.id}/versions`, `${BASE}/${wf.id}/versions/${wf.draft!.id}`]) {
      await http.get(path).expect(401);
    }
    const anon = await anonymous(ctx.app);
    await anon.agent.post(BASE).set(CSRF_HEADER, anon.csrf).send({ name: 'X' }).expect(401);
    await anon.agent.put(`${BASE}/${wf.id}/draft`).set(CSRF_HEADER, anon.csrf).send({ definition: VALID }).expect(401);

    const a = owner.agent;
    const noCsrf = [
      a.post(BASE).send({ name: 'X' }),
      a.patch(`${BASE}/${wf.id}`).send({ name: 'X' }),
      a.post(`${BASE}/${wf.id}/archive`),
      a.post(`${BASE}/${wf.id}/duplicate`).send({ name: 'X' }),
      a.put(`${BASE}/${wf.id}/draft`).send({ definition: VALID }),
      a.delete(`${BASE}/${wf.id}/draft`),
      a.post(`${BASE}/${wf.id}/draft/validate`).send({}),
      a.post(`${BASE}/${wf.id}/versions`).send({ draftId: wf.draft!.id }),
    ];
    for (const r of await Promise.all(noCsrf)) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('CSRF_INVALID');
    }
  });

  it('returns 404 for malformed and unknown workflow ids on every route', async () => {
    for (const id of ['not-a-uuid', MISSING]) {
      const a = owner.agent;
      const results = await Promise.all([
        a.get(`${BASE}/${id}`),
        a.get(`${BASE}/${id}/versions`),
        a.get(`${BASE}/${id}/versions/${MISSING}`),
        a.patch(`${BASE}/${id}`).set(CSRF_HEADER, owner.csrf).send({ name: 'X' }),
        a.post(`${BASE}/${id}/archive`).set(CSRF_HEADER, owner.csrf),
        a.post(`${BASE}/${id}/duplicate`).set(CSRF_HEADER, owner.csrf).send({ name: 'X' }),
        a.put(`${BASE}/${id}/draft`).set(CSRF_HEADER, owner.csrf).send({ definition: VALID }),
        a.delete(`${BASE}/${id}/draft`).set(CSRF_HEADER, owner.csrf),
        a.post(`${BASE}/${id}/draft/validate`).set(CSRF_HEADER, owner.csrf).send({}),
        a.post(`${BASE}/${id}/versions`).set(CSRF_HEADER, owner.csrf).send({ draftId: MISSING }),
      ]);
      results.forEach((r, i) => expect(r.status, `${id} request #${i}`).toBe(404));
    }
  });
});
