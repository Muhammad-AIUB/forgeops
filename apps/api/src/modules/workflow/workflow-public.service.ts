import { Inject, Injectable } from '@nestjs/common';
import { and, count, eq, inArray, sql } from 'drizzle-orm';
import type { WorkflowDefinition } from '@forgeops/contracts';
import { DRIZZLE, type Database } from '../../common/database/database.module';
import { AppError } from '../../common/errors/app-error';
import { workflows, workflowVersions } from './workflow.schema';

export interface PublishedVersionRef {
  workspaceId: string;
  workflowId: string;
  workflowName: string;
  projectId: string | null;
  versionId: string;
  versionNumber: number;
  registryVersion: string;
  definition: WorkflowDefinition;
}

export interface WorkflowRef {
  id: string;
  name: string;
  projectId: string | null;
  archived: boolean;
}

/**
 * Workflow module public interface for other modules (Execution, Dashboard).
 * Other modules never read workflow tables directly (ADR-003).
 */
@Injectable()
export class WorkflowPublicService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  /**
   * Resolves the exact published version an execution will be pinned to (ADR-005, API_DESIGN.md §5).
   * Draft, missing or mismatched versions → 400 INVALID_WORKFLOW_VERSION. Archived workflow → 409.
   * Only a workflow of the caller's workspace resolves; any other is 404 like a missing one (ADR-027).
   */
  async resolvePublishedVersion(workspaceId: string, workflowId: string, versionId: string): Promise<PublishedVersionRef> {
    const [workflow] = await this.db
      .select()
      .from(workflows)
      .where(and(eq(workflows.id, workflowId), eq(workflows.workspaceId, workspaceId)))
      .limit(1);
    if (!workflow) throw AppError.notFound('Workflow', 'WORKFLOW_NOT_FOUND');
    if (workflow.archived) throw AppError.conflict('WORKFLOW_ARCHIVED', 'Archived workflows cannot be executed.');

    const [version] = await this.db
      .select()
      .from(workflowVersions)
      .where(and(eq(workflowVersions.id, versionId), eq(workflowVersions.workflowId, workflowId)))
      .limit(1);
    if (!version || version.status !== 'PUBLISHED' || version.versionNumber === null || !version.registryVersion) {
      throw AppError.badRequest('INVALID_WORKFLOW_VERSION', 'The requested workflow version is invalid.');
    }
    return {
      workspaceId: workflow.workspaceId,
      workflowId: workflow.id,
      workflowName: workflow.name,
      projectId: workflow.projectId,
      versionId: version.id,
      versionNumber: version.versionNumber,
      registryVersion: version.registryVersion,
      definition: version.definition,
    };
  }

  async getWorkflowRefs(ids: readonly string[]): Promise<Map<string, WorkflowRef>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const rows = await this.db
      .select({ id: workflows.id, name: workflows.name, projectId: workflows.projectId, archived: workflows.archived })
      .from(workflows)
      .where(inArray(workflows.id, unique));
    return new Map(rows.map((r) => [r.id, r]));
  }

  async countWorkflows(workspaceId: string): Promise<{ total: number; active: number; archived: number }> {
    const [row] = await this.db
      .select({ total: count(), archived: sql<number>`count(*) filter (where ${workflows.archived})`.mapWith(Number) })
      .from(workflows)
      .where(eq(workflows.workspaceId, workspaceId));
    const total = row?.total ?? 0;
    const archived = row?.archived ?? 0;
    return { total, active: total - archived, archived };
  }
}
