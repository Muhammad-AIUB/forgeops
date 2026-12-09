import { boolean, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { RepositoryMetadata } from '@forgeops/contracts';

/**
 * Projects module tables (ADR-022, IMPLEMENTATION_PLAN.md §5). Only the Projects module reads or writes them.
 * `created_by` is a stored user id (no cross-module foreign key, ADR-003).
 * `repository` is descriptive metadata only: no external integration exists, nothing is ever connected.
 */
export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Owning workspace (ADR-027): a stored identifier, no cross-module foreign key (ADR-003). Every read is scoped by it. */
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    /** Unique inside a workspace (ADR-027). */
    slug: text('slug').notNull(),
    description: text('description').notNull().default(''),
    repository: jsonb('repository').$type<RepositoryMetadata | null>(),
    archived: boolean('archived').notNull().default(false),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').notNull(),
  },
  (t) => [
    uniqueIndex('projects_workspace_slug_uq').on(t.workspaceId, t.slug),
    index('projects_updated_idx').on(t.updatedAt),
    index('projects_archived_idx').on(t.archived),
  ],
);

export type ProjectRow = typeof projects.$inferSelect;
