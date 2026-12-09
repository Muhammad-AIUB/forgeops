import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, ilike, inArray, max, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import {
  DEFINITION_LIMITS,
  DRAFT_REVISION_CONFLICT,
  REGISTRY_VERSION,
  validateWorkflowDefinition,
  type createWorkflowRequestSchema,
  type DefinitionValidationDto,
  type DiscardDraftQuery,
  type DraftRevisionConflictDetails,
  type listWorkflowsQuerySchema,
  type Page,
  type PaginationQuery,
  type PublishVersionRequest,
  type SaveDraftRequest,
  type UpdateWorkflowRequest,
  type WorkflowDefinition,
  type WorkflowDetailDto,
  type WorkflowSummaryDto,
  type WorkflowVersionDto,
} from '@forgeops/contracts';
import { workspaceOf, type ActorRef, type RequestContext } from '../../common/auth/auth-user';
import { DRIZZLE, type Database, type DbOrTx } from '../../common/database/database.module';
import { AppError } from '../../common/errors/app-error';
import { offsetOf, toPage } from '../../common/http/pagination';
import { AuditService } from '../audit/audit.service';
import { ProjectsService, type ProjectRef } from '../projects/projects.service';
import { workflows, workflowVersions, type WorkflowRow, type WorkflowVersionRow } from './workflow.schema';

export type ListWorkflowsQuery = z.output<typeof listWorkflowsQuerySchema>;
export type CreateWorkflowInput = z.output<typeof createWorkflowRequestSchema>;

const EMPTY_DEFINITION: WorkflowDefinition = { steps: [] };

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export function definitionSize(definition: unknown): number {
  return new TextEncoder().encode(JSON.stringify(definition ?? null)).length;
}

export function toVersionDto(row: WorkflowVersionRow): WorkflowVersionDto {
  return {
    id: row.id,
    workflowId: row.workflowId,
    status: row.status,
    versionNumber: row.versionNumber,
    revision: row.revision,
    definition: row.definition,
    registryVersion: row.registryVersion,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
    publishedBy: row.publishedBy,
    changeNote: row.changeNote,
  };
}

/**
 * 409 DRAFT_REVISION_CONFLICT: the client edited (or reviewed) a draft revision that is no longer current.
 * `current` is the draft on the server now (undefined when there is none). Only ids and revision numbers
 * are returned, never draft content or internal errors.
 */
export function draftRevisionConflict(
  expected: { draftId: string | null; expectedRevision: number | null },
  current: Pick<WorkflowVersionRow, 'id' | 'revision'> | undefined,
): AppError {
  const details: DraftRevisionConflictDetails = {
    expectedDraftId: expected.draftId,
    expectedRevision: expected.expectedRevision,
    currentDraftId: current?.id ?? null,
    currentRevision: current?.revision ?? null,
  };
  const message = current
    ? `The draft was changed by someone else and is now at revision ${current.revision}. Reload the latest draft and re-apply your changes.`
    : 'The draft you edited no longer exists (it was published or discarded). Reload the workflow and re-apply your changes.';
  return AppError.conflict(DRAFT_REVISION_CONFLICT, message, details);
}

interface VersionInfo {
  id: string;
  versionNumber: number | null;
  stepCount: number;
}

export function toSummaryDto(
  row: WorkflowRow,
  project: ProjectRef | undefined,
  draft: VersionInfo | undefined,
  published: VersionInfo | undefined,
): WorkflowSummaryDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    projectId: row.projectId,
    projectName: project?.name ?? null,
    archived: row.archived,
    latestPublishedVersionId: published?.id ?? null,
    latestPublishedVersionNumber: published?.versionNumber ?? null,
    hasDraft: draft !== undefined,
    stepCount: (draft ?? published)?.stepCount ?? 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    createdBy: row.createdBy,
  };
}

/**
 * Workflow management (Feature 05/06): workflows, one editable draft, immutable published versions.
 * Publishing assigns the next version number server-side inside one transaction that locks the
 * workflow row (ADR-005). Published rows are never updated (also enforced by a DB trigger).
 */
@Injectable()
export class WorkflowService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly projects: ProjectsService,
  ) {}

  // ---------- Queries ----------

  async list(workspaceId: string, query: ListWorkflowsQuery): Promise<Page<WorkflowSummaryDto>> {
    const filters: SQL[] = [eq(workflows.workspaceId, workspaceId)];
    if (query.archived !== 'all') filters.push(eq(workflows.archived, query.archived === 'true'));
    if (query.projectId) filters.push(eq(workflows.projectId, query.projectId));
    if (query.q) filters.push(ilike(workflows.name, `%${escapeLike(query.q)}%`));
    const where = and(...filters);
    const direction = query.order === 'asc' ? asc : desc;
    const sortColumn =
      query.sort === 'name' ? sql`lower(${workflows.name})` : query.sort === 'createdAt' ? workflows.createdAt : workflows.updatedAt;

    const [rows, totals] = await Promise.all([
      this.db
        .select()
        .from(workflows)
        .where(where)
        .orderBy(direction(sortColumn), direction(workflows.id))
        .limit(query.pageSize)
        .offset(offsetOf(query.page, query.pageSize)),
      this.db.select({ value: count() }).from(workflows).where(where),
    ]);
    return toPage(await this.summaries(rows), totals[0]?.value ?? 0, query.page, query.pageSize);
  }

  async get(workspaceId: string, id: string): Promise<WorkflowDetailDto> {
    return this.detail(this.db, await this.findOrThrow(this.db, workspaceId, id));
  }

  async listVersions(workspaceId: string, workflowId: string, query: PaginationQuery): Promise<Page<WorkflowVersionDto>> {
    await this.findOrThrow(this.db, workspaceId, workflowId);
    const where = eq(workflowVersions.workflowId, workflowId);
    const [rows, totals] = await Promise.all([
      this.db
        .select()
        .from(workflowVersions)
        .where(where)
        // Draft first, then published versions newest first.
        .orderBy(sql`case when ${workflowVersions.status} = 'DRAFT' then 0 else 1 end`, desc(workflowVersions.versionNumber))
        .limit(query.pageSize)
        .offset(offsetOf(query.page, query.pageSize)),
      this.db.select({ value: count() }).from(workflowVersions).where(where),
    ]);
    return toPage(rows.map(toVersionDto), totals[0]?.value ?? 0, query.page, query.pageSize);
  }

  async getVersion(workspaceId: string, workflowId: string, versionId: string): Promise<WorkflowVersionDto> {
    await this.findOrThrow(this.db, workspaceId, workflowId);
    const [row] = await this.db
      .select()
      .from(workflowVersions)
      .where(and(eq(workflowVersions.id, versionId), eq(workflowVersions.workflowId, workflowId)))
      .limit(1);
    if (!row) throw AppError.notFound('Workflow version', 'WORKFLOW_VERSION_NOT_FOUND');
    return toVersionDto(row);
  }

  // ---------- Workflow metadata ----------

  async create(input: CreateWorkflowInput, ctx: RequestContext): Promise<WorkflowDetailDto> {
    const actor = requireActor(ctx);
    const workspaceId = workspaceOf(ctx);
    if (input.projectId) await this.projects.assertAssignable(workspaceId, input.projectId);
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(workflows)
        .values({ workspaceId, name: input.name, description: input.description, projectId: input.projectId, createdBy: actor.id })
        .returning();
      await tx.insert(workflowVersions).values({ workflowId: row!.id, status: 'DRAFT', definition: EMPTY_DEFINITION, createdBy: actor.id });
      await this.audit.record(
        {
          workspaceId,
          actor,
          action: 'workflow.created',
          targetType: 'workflow',
          targetId: row!.id,
          requestId: ctx.requestId,
          metadata: { name: row!.name, projectId: row!.projectId },
        },
        tx,
      );
      return this.detail(tx, row!);
    });
  }

  async update(id: string, input: UpdateWorkflowRequest, ctx: RequestContext): Promise<WorkflowDetailDto> {
    const actor = requireActor(ctx);
    const workspaceId = workspaceOf(ctx);
    return this.db.transaction(async (tx) => {
      const current = await this.lockEditable(tx, workspaceId, id);
      const changes: Partial<typeof workflows.$inferInsert> = {};
      if (input.name !== undefined && input.name !== current.name) changes.name = input.name;
      if (input.description !== undefined && input.description !== current.description) changes.description = input.description;
      if (input.projectId !== undefined && input.projectId !== current.projectId) {
        if (input.projectId !== null) await this.projects.assertAssignable(workspaceId, input.projectId);
        changes.projectId = input.projectId;
      }
      const fields = Object.keys(changes);
      if (fields.length === 0) return this.detail(tx, current);
      const [row] = await tx
        .update(workflows)
        .set({ ...changes, updatedAt: new Date() })
        .where(eq(workflows.id, id))
        .returning();
      await this.audit.record(
        { workspaceId, actor, action: 'workflow.updated', targetType: 'workflow', targetId: id, requestId: ctx.requestId, metadata: { fields } },
        tx,
      );
      return this.detail(tx, row!);
    });
  }

  /** Archives a workflow. Published versions and executions stay intact. Idempotent. */
  async archive(id: string, ctx: RequestContext): Promise<WorkflowDetailDto> {
    const actor = requireActor(ctx);
    const workspaceId = workspaceOf(ctx);
    return this.db.transaction(async (tx) => {
      const current = await this.lock(tx, workspaceId, id);
      if (current.archived) return this.detail(tx, current);
      const now = new Date();
      const [row] = await tx
        .update(workflows)
        .set({ archived: true, archivedAt: now, updatedAt: now })
        .where(eq(workflows.id, id))
        .returning();
      await this.audit.record(
        { workspaceId, actor, action: 'workflow.archived', targetType: 'workflow', targetId: id, requestId: ctx.requestId, metadata: { name: current.name } },
        tx,
      );
      return this.detail(tx, row!);
    });
  }

  /**
   * Creates a new workflow whose draft copies the source's draft, or its latest published version.
   * The project is kept only if it can still receive workflows (exists and is not archived).
   */
  async duplicate(sourceId: string, name: string, ctx: RequestContext): Promise<WorkflowDetailDto> {
    const actor = requireActor(ctx);
    const workspaceId = workspaceOf(ctx);
    const source = await this.findOrThrow(this.db, workspaceId, sourceId);
    let projectId = source.projectId;
    if (projectId) {
      const ref = (await this.projects.getProjectRefs(workspaceId, [projectId])).get(projectId);
      if (!ref || ref.archived) projectId = null;
    }
    return this.db.transaction(async (tx) => {
      const draft = await this.findDraft(tx, sourceId);
      const published = draft ? undefined : await this.findLatestPublished(tx, sourceId);
      const definition = (draft ?? published)?.definition ?? EMPTY_DEFINITION;
      const [row] = await tx
        .insert(workflows)
        .values({ workspaceId, name, description: source.description, projectId, createdBy: actor.id })
        .returning();
      await tx.insert(workflowVersions).values({ workflowId: row!.id, status: 'DRAFT', definition, createdBy: actor.id });
      await this.audit.record(
        {
          workspaceId,
          actor,
          action: 'workflow.duplicated',
          targetType: 'workflow',
          targetId: row!.id,
          requestId: ctx.requestId,
          metadata: {
            sourceWorkflowId: sourceId,
            sourceVersionId: (draft ?? published)?.id ?? null,
            name,
          },
        },
        tx,
      );
      return this.detail(tx, row!);
    });
  }

  // ---------- Drafts ----------

  /**
   * Saves the draft (incomplete drafts allowed) with optimistic concurrency:
   * - `draftId` + `expectedRevision`: one conditional UPDATE (`WHERE id = draftId AND status = 'DRAFT'
   *   AND revision = expectedRevision`, `SET revision = revision + 1`). If another save, a publish or a
   *   discard got there first, no row matches and the request fails with 409 DRAFT_REVISION_CONFLICT.
   * - both null: creates a new draft at revision 1 (e.g. after a publish), only if none exists. The partial
   *   unique index (one draft per workflow) turns a concurrent second create into a no-op and then a 409.
   * The workflow row lock still serialises writers; the conditional statements are the guarantee.
   */
  async saveDraft(id: string, input: SaveDraftRequest, ctx: RequestContext): Promise<WorkflowVersionDto> {
    const actor = requireActor(ctx);
    const { definition } = input;
    if (definitionSize(definition) > DEFINITION_LIMITS.maxDefinitionBytes) {
      throw AppError.badRequest('DEFINITION_TOO_LARGE', `Definition exceeds ${DEFINITION_LIMITS.maxDefinitionBytes} bytes.`);
    }
    const workspaceId = workspaceOf(ctx);
    return this.db.transaction(async (tx) => {
      await this.lockEditable(tx, workspaceId, id);
      const now = new Date();
      let row: WorkflowVersionRow | undefined;
      if (input.draftId === null || input.expectedRevision === null) {
        const existing = await this.findDraft(tx, id);
        if (existing) throw draftRevisionConflict(input, existing);
        [row] = await tx
          .insert(workflowVersions)
          .values({ workflowId: id, status: 'DRAFT', definition, createdBy: actor.id })
          .onConflictDoNothing()
          .returning();
      } else {
        [row] = await tx
          .update(workflowVersions)
          .set({ definition, revision: sql`${workflowVersions.revision} + 1`, updatedAt: now })
          .where(
            and(
              eq(workflowVersions.id, input.draftId),
              eq(workflowVersions.workflowId, id),
              eq(workflowVersions.status, 'DRAFT'),
              eq(workflowVersions.revision, input.expectedRevision),
            ),
          )
          .returning();
      }
      if (!row) throw draftRevisionConflict(input, await this.findDraft(tx, id));
      await tx.update(workflows).set({ updatedAt: now }).where(eq(workflows.id, id));
      await this.audit.record(
        {
          workspaceId,
          actor,
          action: 'workflow.draft_saved',
          targetType: 'workflow',
          targetId: id,
          requestId: ctx.requestId,
          metadata: { versionId: row.id, revision: row.revision, stepCount: definition.steps.length, newDraft: input.draftId === null },
        },
        tx,
      );
      return toVersionDto(row);
    });
  }

  /**
   * Discards the draft the client names, only if it is still at the expected revision: one conditional
   * DELETE (`WHERE id = draftId AND status = 'DRAFT' AND revision = expectedRevision`). A newer draft saved
   * by someone else is never deleted (409 DRAFT_REVISION_CONFLICT); no draft at all is 409 NO_DRAFT.
   */
  async discardDraft(id: string, expected: DiscardDraftQuery, ctx: RequestContext): Promise<void> {
    const actor = requireActor(ctx);
    const workspaceId = workspaceOf(ctx);
    await this.db.transaction(async (tx) => {
      await this.lockEditable(tx, workspaceId, id);
      const draft = await this.findDraft(tx, id);
      if (!draft) throw AppError.conflict('NO_DRAFT', 'This workflow has no draft.');
      const deleted = await tx
        .delete(workflowVersions)
        .where(
          and(
            eq(workflowVersions.id, expected.draftId),
            eq(workflowVersions.workflowId, id),
            eq(workflowVersions.status, 'DRAFT'),
            eq(workflowVersions.revision, expected.expectedRevision),
          ),
        )
        .returning({ id: workflowVersions.id });
      if (deleted.length === 0) throw draftRevisionConflict(expected, draft);
      await tx.update(workflows).set({ updatedAt: new Date() }).where(eq(workflows.id, id));
      await this.audit.record(
        {
          workspaceId,
          actor,
          action: 'workflow.draft_discarded',
          targetType: 'workflow',
          targetId: id,
          requestId: ctx.requestId,
          metadata: { versionId: draft.id, revision: draft.revision },
        },
        tx,
      );
    });
  }

  /**
   * Full publish-time validation (authoritative). Validates `candidate` when given (unsaved builder
   * content), otherwise the stored draft.
   */
  async validateDraft(workspaceId: string, id: string, candidate: unknown): Promise<DefinitionValidationDto> {
    await this.findOrThrow(this.db, workspaceId, id);
    if (candidate !== undefined) return validateWorkflowDefinition(candidate);
    const draft = await this.findDraft(this.db, id);
    if (!draft) throw AppError.conflict('NO_DRAFT', 'This workflow has no draft.');
    return validateWorkflowDefinition(draft.definition);
  }

  /**
   * Publishes the current draft as the next immutable version. One transaction: lock the workflow row,
   * check the draft id and revision the user reviewed, validate exactly that content, assign
   * `max(version_number) + 1` (ADR-005). The final UPDATE is conditional on the same revision, so stale
   * content can never become a published version.
   */
  async publish(id: string, input: PublishVersionRequest, ctx: RequestContext): Promise<WorkflowVersionDto> {
    const actor = requireActor(ctx);
    const workspaceId = workspaceOf(ctx);
    return this.db.transaction(async (tx) => {
      await this.lockEditable(tx, workspaceId, id);
      const draft = await this.findDraft(tx, id);
      if (!draft || draft.id !== input.draftId || draft.revision !== input.expectedRevision) {
        throw draftRevisionConflict(input, draft);
      }
      const validation = validateWorkflowDefinition(draft.definition);
      if (!validation.valid) {
        throw AppError.unprocessable('INVALID_DEFINITION', 'The workflow definition is not valid.', { issues: validation.issues });
      }
      const [last] = await tx
        .select({ value: max(workflowVersions.versionNumber) })
        .from(workflowVersions)
        .where(eq(workflowVersions.workflowId, id));
      const versionNumber = (last?.value ?? 0) + 1;
      const now = new Date();
      const [row] = await tx
        .update(workflowVersions)
        .set({
          status: 'PUBLISHED',
          versionNumber,
          registryVersion: REGISTRY_VERSION,
          publishedAt: now,
          publishedBy: actor.id,
          changeNote: input.changeNote ?? null,
          updatedAt: now,
        })
        .where(
          and(
            eq(workflowVersions.id, draft.id),
            eq(workflowVersions.status, 'DRAFT'),
            eq(workflowVersions.revision, input.expectedRevision),
          ),
        )
        .returning();
      if (!row) throw draftRevisionConflict(input, await this.findDraft(tx, id));
      await tx.update(workflows).set({ updatedAt: now }).where(eq(workflows.id, id));
      await this.audit.record(
        {
          workspaceId,
          actor,
          action: 'workflow.published',
          targetType: 'workflow',
          targetId: id,
          requestId: ctx.requestId,
          metadata: { versionId: row.id, versionNumber, revision: row.revision, registryVersion: REGISTRY_VERSION, stepCount: row.definition.steps.length },
        },
        tx,
      );
      return toVersionDto(row);
    });
  }

  // ---------- Helpers ----------

  private async summaries(rows: WorkflowRow[]): Promise<WorkflowSummaryDto[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const stepCount = sql<number>`coalesce(jsonb_array_length(${workflowVersions.definition} -> 'steps'), 0)`.mapWith(Number);
    const [drafts, published, projectRefs] = await Promise.all([
      this.db
        .select({ workflowId: workflowVersions.workflowId, id: workflowVersions.id, versionNumber: workflowVersions.versionNumber, stepCount })
        .from(workflowVersions)
        .where(and(inArray(workflowVersions.workflowId, ids), eq(workflowVersions.status, 'DRAFT'))),
      this.db
        .selectDistinctOn([workflowVersions.workflowId], {
          workflowId: workflowVersions.workflowId,
          id: workflowVersions.id,
          versionNumber: workflowVersions.versionNumber,
          stepCount,
        })
        .from(workflowVersions)
        .where(and(inArray(workflowVersions.workflowId, ids), eq(workflowVersions.status, 'PUBLISHED')))
        .orderBy(workflowVersions.workflowId, desc(workflowVersions.versionNumber)),
      // Rows of one page all come from one workspace (list is scoped); refs are looked up in that workspace only.
      this.projects.getProjectRefs(rows[0]!.workspaceId, rows.map((r) => r.projectId)),
    ]);
    const draftBy = new Map(drafts.map((d) => [d.workflowId, d]));
    const publishedBy = new Map(published.map((p) => [p.workflowId, p]));
    return rows.map((r) =>
      toSummaryDto(r, r.projectId ? projectRefs.get(r.projectId) : undefined, draftBy.get(r.id), publishedBy.get(r.id)),
    );
  }

  private async detail(db: DbOrTx, row: WorkflowRow): Promise<WorkflowDetailDto> {
    const [draft, published, projectRefs] = await Promise.all([
      this.findDraft(db, row.id),
      this.findLatestPublished(db, row.id),
      this.projects.getProjectRefs(row.workspaceId, [row.projectId]),
    ]);
    const info = (v: WorkflowVersionRow | undefined): VersionInfo | undefined =>
      v ? { id: v.id, versionNumber: v.versionNumber, stepCount: v.definition.steps?.length ?? 0 } : undefined;
    return {
      ...toSummaryDto(row, row.projectId ? projectRefs.get(row.projectId) : undefined, info(draft), info(published)),
      draft: draft ? toVersionDto(draft) : null,
      latestPublished: published ? toVersionDto(published) : null,
    };
  }

  private async findDraft(db: DbOrTx, workflowId: string): Promise<WorkflowVersionRow | undefined> {
    const [row] = await db
      .select()
      .from(workflowVersions)
      .where(and(eq(workflowVersions.workflowId, workflowId), eq(workflowVersions.status, 'DRAFT')))
      .limit(1);
    return row;
  }

  private async findLatestPublished(db: DbOrTx, workflowId: string): Promise<WorkflowVersionRow | undefined> {
    const [row] = await db
      .select()
      .from(workflowVersions)
      .where(and(eq(workflowVersions.workflowId, workflowId), eq(workflowVersions.status, 'PUBLISHED')))
      .orderBy(desc(workflowVersions.versionNumber))
      .limit(1);
    return row;
  }

  /** Another workspace's workflow is reported exactly like a missing one (ADR-027). */
  private async findOrThrow(db: DbOrTx, workspaceId: string, id: string): Promise<WorkflowRow> {
    const [row] = await db
      .select()
      .from(workflows)
      .where(and(eq(workflows.id, id), eq(workflows.workspaceId, workspaceId)))
      .limit(1);
    if (!row) throw AppError.notFound('Workflow', 'WORKFLOW_NOT_FOUND');
    return row;
  }

  /** Row lock that serialises every change to one workflow (drafts, publish, archive). */
  private async lock(tx: DbOrTx, workspaceId: string, id: string): Promise<WorkflowRow> {
    const [row] = await tx
      .select()
      .from(workflows)
      .where(and(eq(workflows.id, id), eq(workflows.workspaceId, workspaceId)))
      .limit(1)
      .for('update');
    if (!row) throw AppError.notFound('Workflow', 'WORKFLOW_NOT_FOUND');
    return row;
  }

  private async lockEditable(tx: DbOrTx, workspaceId: string, id: string): Promise<WorkflowRow> {
    const row = await this.lock(tx, workspaceId, id);
    if (row.archived) throw AppError.conflict('WORKFLOW_ARCHIVED', 'Archived workflows cannot be changed.');
    return row;
  }
}

function requireActor(ctx: RequestContext): ActorRef {
  if (!ctx.actor) throw AppError.unauthorized();
  return ctx.actor;
}
