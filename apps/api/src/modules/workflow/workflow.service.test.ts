import { describe, expect, it } from 'vitest';
import { DRAFT_REVISION_CONFLICT, draftRevisionConflictDetailsSchema, publishVersionRequestSchema, saveDraftRequestSchema } from '@forgeops/contracts';
import { AppError } from '../../common/errors/app-error';
import { definitionSize, draftRevisionConflict, escapeLike, toSummaryDto, toVersionDto } from './workflow.service';
import type { WorkflowRow, WorkflowVersionRow } from './workflow.schema';

const now = new Date('2026-11-30T10:00:00.000Z');
const wf: WorkflowRow = {
  id: 'w1',
  workspaceId: 'ws1',
  name: 'W',
  description: '',
  projectId: 'p1',
  archived: false,
  createdAt: now,
  updatedAt: now,
  createdBy: 'u1',
  archivedAt: null,
};

describe('workflow mapping helpers', () => {
  it('escapes LIKE wildcards', () => {
    expect(escapeLike('50%_off\\')).toBe('50\\%\\_off\\\\');
  });

  it('measures definition size in UTF-8 bytes', () => {
    expect(definitionSize({ steps: [] })).toBe(12);
    expect(definitionSize('é')).toBe(4);
  });

  it('prefers the draft step count, falls back to the published one, then zero', () => {
    const draft = { id: 'd', versionNumber: null, stepCount: 3 };
    const published = { id: 'v', versionNumber: 2, stepCount: 5 };
    expect(toSummaryDto(wf, { id: 'p1', name: 'P', archived: true }, draft, published)).toMatchObject({
      stepCount: 3,
      hasDraft: true,
      projectName: 'P',
      latestPublishedVersionId: 'v',
      latestPublishedVersionNumber: 2,
    });
    expect(toSummaryDto(wf, undefined, undefined, published)).toMatchObject({ stepCount: 5, hasDraft: false, projectName: null });
    expect(toSummaryDto(wf, undefined, undefined, undefined)).toMatchObject({ stepCount: 0, latestPublishedVersionId: null });
  });

  it('maps version rows with ISO dates and null publish fields for drafts', () => {
    const row: WorkflowVersionRow = {
      id: 'd',
      workflowId: 'w1',
      status: 'DRAFT',
      versionNumber: null,
      revision: 1,
      definition: { steps: [] },
      registryVersion: null,
      changeNote: null,
      createdAt: now,
      createdBy: 'u1',
      updatedAt: now,
      publishedAt: null,
      publishedBy: null,
    };
    expect(toVersionDto(row)).toEqual({
      id: 'd',
      workflowId: 'w1',
      status: 'DRAFT',
      versionNumber: null,
      revision: 1,
      definition: { steps: [] },
      registryVersion: null,
      createdAt: '2026-11-30T10:00:00.000Z',
      createdBy: 'u1',
      publishedAt: null,
      publishedBy: null,
      changeNote: null,
    });
  });
});

const DRAFT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe('draft revision conflicts', () => {
  it('builds a 409 DRAFT_REVISION_CONFLICT with expected and current revision', () => {
    const err = draftRevisionConflict({ draftId: DRAFT, expectedRevision: 2 }, { id: DRAFT, revision: 3 });
    expect(err).toBeInstanceOf(AppError);
    expect(err.statusCode).toBe(409);
    expect(err.code).toBe(DRAFT_REVISION_CONFLICT);
    expect(err.details).toEqual({ expectedDraftId: DRAFT, expectedRevision: 2, currentDraftId: DRAFT, currentRevision: 3 });
    expect(draftRevisionConflictDetailsSchema.safeParse(err.details).success).toBe(true);
    expect(err.message).toMatch(/revision 3/);
  });

  it('reports a missing draft (published or discarded meanwhile) with null current fields', () => {
    const err = draftRevisionConflict({ draftId: DRAFT, expectedRevision: 1 }, undefined);
    expect(err.details).toEqual({ expectedDraftId: DRAFT, expectedRevision: 1, currentDraftId: null, currentRevision: null });
    expect(err.message).toMatch(/no longer exists/);
  });

  it('reports a draft created by someone else when the client expected none', () => {
    const err = draftRevisionConflict({ draftId: null, expectedRevision: null }, { id: OTHER, revision: 1 });
    expect(err.details).toEqual({ expectedDraftId: null, expectedRevision: null, currentDraftId: OTHER, currentRevision: 1 });
  });

  it('never puts draft content or database errors into the conflict', () => {
    const err = draftRevisionConflict({ draftId: DRAFT, expectedRevision: 1 }, { id: DRAFT, revision: 2 });
    expect(Object.keys(err.details as object).sort()).toEqual(['currentDraftId', 'currentRevision', 'expectedDraftId', 'expectedRevision']);
  });
});

describe('draft revision request validation', () => {
  const definition = { steps: [] };

  it('accepts an existing-draft save and a first-draft save', () => {
    expect(saveDraftRequestSchema.safeParse({ definition, draftId: DRAFT, expectedRevision: 1 }).success).toBe(true);
    expect(saveDraftRequestSchema.safeParse({ definition, draftId: null, expectedRevision: null }).success).toBe(true);
  });

  it.each([
    ['missing revision fields', { definition }],
    ['revision 0', { definition, draftId: DRAFT, expectedRevision: 0 }],
    ['negative revision', { definition, draftId: DRAFT, expectedRevision: -1 }],
    ['fractional revision', { definition, draftId: DRAFT, expectedRevision: 1.5 }],
    ['string revision', { definition, draftId: DRAFT, expectedRevision: '1' }],
    ['revision above int4', { definition, draftId: DRAFT, expectedRevision: 2_147_483_648 }],
    ['draftId without revision', { definition, draftId: DRAFT, expectedRevision: null }],
    ['revision without draftId', { definition, draftId: null, expectedRevision: 1 }],
    ['invalid draftId', { definition, draftId: 'nope', expectedRevision: 1 }],
  ])('rejects a save with %s', (_label, body) => {
    expect(saveDraftRequestSchema.safeParse(body).success).toBe(false);
  });

  it('requires draftId and a positive integer expectedRevision to publish', () => {
    expect(publishVersionRequestSchema.safeParse({ draftId: DRAFT, expectedRevision: 4, changeNote: 'x' }).success).toBe(true);
    expect(publishVersionRequestSchema.safeParse({ draftId: DRAFT }).success).toBe(false);
    expect(publishVersionRequestSchema.safeParse({ draftId: DRAFT, expectedRevision: 0 }).success).toBe(false);
    expect(publishVersionRequestSchema.safeParse({ draftId: DRAFT, expectedRevision: null }).success).toBe(false);
  });
});
