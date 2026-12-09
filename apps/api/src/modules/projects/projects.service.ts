import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  createProjectRequestSchema,
  listProjectsQuerySchema,
  Page,
  ProjectDto,
  UpdateProjectRequest,
} from '@forgeops/contracts';
import { workspaceOf, type ActorRef, type RequestContext } from '../../common/auth/auth-user';
import { DRIZZLE, type Database, type DbOrTx } from '../../common/database/database.module';
import { AppError } from '../../common/errors/app-error';
import { offsetOf, toPage } from '../../common/http/pagination';
import { AuditService } from '../audit/audit.service';
import { projects, type ProjectRow } from './projects.schema';

export type ListProjectsQuery = z.output<typeof listProjectsQuerySchema>;
export type CreateProjectInput = z.output<typeof createProjectRequestSchema>;

/** Minimal project reference other modules may use (ADR-003: they never read the projects table). */
export interface ProjectRef {
  id: string;
  name: string;
  archived: boolean;
}

/** Escapes LIKE/ILIKE wildcards so user search text is matched literally. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export function toProjectDto(row: ProjectRow): ProjectDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    repository: row.repository ?? null,
    // No external integration exists in the MVP (ADR-022); never report a connected state.
    integrationStatus: 'not_configured',
    archived: row.archived,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    createdBy: row.createdBy,
  };
}

/**
 * Projects module service. Its public interface for other modules is `getProjectRefs` and
 * `assertAssignable`; the remaining methods back the Projects HTTP API.
 */
@Injectable()
export class ProjectsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  // ---------- Public interface (other modules) ----------

  /** Looks up projects of one workspace by id (ADR-027). Unknown ids and other workspaces' ids are absent from the map. */
  async getProjectRefs(workspaceId: string, ids: readonly (string | null | undefined)[]): Promise<Map<string, ProjectRef>> {
    const unique = [...new Set(ids.filter((id): id is string => typeof id === 'string'))];
    if (unique.length === 0) return new Map();
    const rows = await this.db
      .select({ id: projects.id, name: projects.name, archived: projects.archived })
      .from(projects)
      .where(and(eq(projects.workspaceId, workspaceId), inArray(projects.id, unique)));
    return new Map(rows.map((r) => [r.id, r]));
  }

  /**
   * A project can receive workflows only if it exists in the same workspace and is not archived; otherwise
   * 400 INVALID_PROJECT. Another workspace's project is reported exactly like a missing one (ADR-027).
   */
  async assertAssignable(workspaceId: string, id: string): Promise<ProjectRef> {
    const ref = (await this.getProjectRefs(workspaceId, [id])).get(id);
    if (!ref) throw AppError.badRequest('INVALID_PROJECT', 'The selected project does not exist.');
    if (ref.archived) throw AppError.badRequest('INVALID_PROJECT', 'The selected project is archived.');
    return ref;
  }

  // ---------- HTTP API ----------

  async list(workspaceId: string, query: ListProjectsQuery): Promise<Page<ProjectDto>> {
    const filters: SQL[] = [eq(projects.workspaceId, workspaceId)];
    if (query.archived !== 'all') filters.push(eq(projects.archived, query.archived === 'true'));
    if (query.q) {
      const pattern = `%${escapeLike(query.q)}%`;
      filters.push(or(ilike(projects.name, pattern), ilike(projects.slug, pattern))!);
    }
    const where = and(...filters);
    const direction = query.order === 'asc' ? asc : desc;
    const sortColumn =
      query.sort === 'name' ? sql`lower(${projects.name})` : query.sort === 'createdAt' ? projects.createdAt : projects.updatedAt;

    const [rows, totals] = await Promise.all([
      this.db
        .select()
        .from(projects)
        .where(where)
        .orderBy(direction(sortColumn), direction(projects.id))
        .limit(query.pageSize)
        .offset(offsetOf(query.page, query.pageSize)),
      this.db.select({ value: count() }).from(projects).where(where),
    ]);
    return toPage(rows.map(toProjectDto), totals[0]?.value ?? 0, query.page, query.pageSize);
  }

  async get(workspaceId: string, id: string): Promise<ProjectDto> {
    return toProjectDto(await this.findOrThrow(this.db, workspaceId, id));
  }

  async create(input: CreateProjectInput, ctx: RequestContext): Promise<ProjectDto> {
    const actor = requireActor(ctx);
    const workspaceId = workspaceOf(ctx);
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(projects)
        .values({
          workspaceId,
          name: input.name,
          slug: input.slug,
          description: input.description,
          repository: input.repository,
          createdBy: actor.id,
        })
        .onConflictDoNothing({ target: [projects.workspaceId, projects.slug] })
        .returning();
      if (!row) throw AppError.conflict('SLUG_TAKEN', 'A project with this slug already exists.');
      await this.audit.record(
        {
          workspaceId,
          actor,
          action: 'project.created',
          targetType: 'project',
          targetId: row.id,
          requestId: ctx.requestId,
          metadata: { name: row.name, slug: row.slug },
        },
        tx,
      );
      return toProjectDto(row);
    });
  }

  async update(id: string, input: UpdateProjectRequest, ctx: RequestContext): Promise<ProjectDto> {
    const actor = requireActor(ctx);
    const workspaceId = workspaceOf(ctx);
    return this.db.transaction(async (tx) => {
      const current = await this.findOrThrow(tx, workspaceId, id, true);
      if (current.archived) throw AppError.conflict('PROJECT_ARCHIVED', 'Archived projects cannot be edited. Restore the project first.');
      const changes: Partial<typeof projects.$inferInsert> = {};
      if (input.name !== undefined) changes.name = input.name;
      if (input.description !== undefined) changes.description = input.description;
      if (input.repository !== undefined) changes.repository = input.repository;
      const fields = Object.keys(changes);
      if (fields.length === 0) return toProjectDto(current);
      const [row] = await tx
        .update(projects)
        .set({ ...changes, updatedAt: new Date() })
        .where(eq(projects.id, id))
        .returning();
      await this.audit.record(
        { workspaceId, actor, action: 'project.updated', targetType: 'project', targetId: id, requestId: ctx.requestId, metadata: { fields } },
        tx,
      );
      return toProjectDto(row!);
    });
  }

  /** Archives a project. Existing workflows keep their project id; new assignments are rejected. Idempotent. */
  archive(id: string, ctx: RequestContext): Promise<ProjectDto> {
    return this.setArchived(id, true, ctx);
  }

  /** Restores an archived project. Idempotent. */
  restore(id: string, ctx: RequestContext): Promise<ProjectDto> {
    return this.setArchived(id, false, ctx);
  }

  private async setArchived(id: string, archived: boolean, ctx: RequestContext): Promise<ProjectDto> {
    const actor = requireActor(ctx);
    const workspaceId = workspaceOf(ctx);
    return this.db.transaction(async (tx) => {
      const current = await this.findOrThrow(tx, workspaceId, id, true);
      if (current.archived === archived) return toProjectDto(current);
      const now = new Date();
      const [row] = await tx
        .update(projects)
        .set({ archived, archivedAt: archived ? now : null, updatedAt: now })
        .where(eq(projects.id, id))
        .returning();
      await this.audit.record(
        {
          workspaceId,
          actor,
          action: archived ? 'project.archived' : 'project.restored',
          targetType: 'project',
          targetId: id,
          requestId: ctx.requestId,
          metadata: { name: current.name, slug: current.slug },
        },
        tx,
      );
      return toProjectDto(row!);
    });
  }

  /** Another workspace's project is reported exactly like a missing one (ADR-027). */
  private async findOrThrow(db: DbOrTx, workspaceId: string, id: string, forUpdate = false): Promise<ProjectRow> {
    const query = db
      .select()
      .from(projects)
      .where(and(eq(projects.id, id), eq(projects.workspaceId, workspaceId)))
      .limit(1);
    const [row] = forUpdate ? await query.for('update') : await query;
    if (!row) throw AppError.notFound('Project', 'PROJECT_NOT_FOUND');
    return row;
  }
}

function requireActor(ctx: RequestContext): ActorRef {
  if (!ctx.actor) throw AppError.unauthorized();
  return ctx.actor;
}
