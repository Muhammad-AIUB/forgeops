import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { WorkflowDefinition } from '@forgeops/contracts';

/**
 * Workflow module tables (DATA_ARCHITECTURE.md §2, §4; ADR-005).
 * `project_id` is a stored identifier validated through the Projects public interface (ADR-003, ADR-022).
 */
export const workflows = pgTable(
  'workflows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Owning workspace (ADR-027): a stored identifier, no cross-module foreign key (ADR-003). Every read is scoped by it. */
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    projectId: uuid('project_id'),
    archived: boolean('archived').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').notNull(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
  },
  (t) => [
    index('workflows_project_idx').on(t.projectId),
    index('workflows_updated_idx').on(t.updatedAt),
    index('workflows_workspace_updated_idx').on(t.workspaceId, t.updatedAt),
  ],
);

/**
 * A DRAFT row is editable and has no version number. Publishing turns the draft into an immutable
 * PUBLISHED row with the next server-assigned version number (ADR-005). Published rows are never updated
 * (enforced by a trigger in the migration). At most one draft per workflow.
 */
export const workflowVersions = pgTable(
  'workflow_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'restrict' }),
    status: text('status', { enum: ['DRAFT', 'PUBLISHED'] }).notNull(),
    versionNumber: integer('version_number'),
    /**
     * Optimistic-concurrency revision: 1 for a new draft, +1 on every successful save. Saves and publish
     * are conditional on the revision the client last saw (`WHERE revision = expected`), so a stale writer
     * can never overwrite or publish newer content. Frozen once the row is PUBLISHED.
     */
    revision: integer('revision').notNull().default(1),
    definition: jsonb('definition').$type<WorkflowDefinition>().notNull(),
    /** Activity Registry version the definition was validated against at publish time. */
    registryVersion: text('registry_version'),
    changeNote: text('change_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    publishedBy: uuid('published_by'),
  },
  (t) => [
    uniqueIndex('workflow_versions_number_uq').on(t.workflowId, t.versionNumber),
    uniqueIndex('workflow_versions_one_draft_uq').on(t.workflowId).where(sql`${t.status} = 'DRAFT'`),
    check('workflow_versions_revision_check', sql`${t.revision} >= 1`),
    check(
      'workflow_versions_status_number_check',
      sql`(${t.status} = 'DRAFT' and ${t.versionNumber} is null) or (${t.status} = 'PUBLISHED' and ${t.versionNumber} is not null and ${t.publishedAt} is not null)`,
    ),
  ],
);

export type WorkflowRow = typeof workflows.$inferSelect;
export type WorkflowVersionRow = typeof workflowVersions.$inferSelect;
