import { describe, expect, it } from 'vitest';
import { definitionSize, escapeLike, toSummaryDto, toVersionDto } from './workflow.service';
import type { WorkflowRow, WorkflowVersionRow } from './workflow.schema';

const now = new Date('2026-11-30T10:00:00.000Z');
const wf: WorkflowRow = {
  id: 'w1',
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
