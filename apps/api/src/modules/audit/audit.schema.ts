import { index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Append-only audit history (Audit module). No API updates or deletes rows; the migration also
 * installs a trigger that rejects UPDATE and DELETE at the database level.
 * Actor and target are stored identifiers plus snapshots, not foreign keys (ADR-003).
 */
export const auditEvents = pgTable(
  'audit_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * Workspace the event belongs to (ADR-027), or NULL for platform events that belong to no workspace (failed sign-in
     * for an unknown email, a rejected invitation token, operator commands). Owners see only their workspace's events.
     */
    workspaceId: uuid('workspace_id'),
    actorId: uuid('actor_id'),
    actorName: text('actor_name'),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    outcome: text('outcome', { enum: ['success', 'failure', 'denied'] }).notNull().default('success'),
    severity: text('severity', { enum: ['info', 'warning', 'security'] }).notNull().default('info'),
    requestId: text('request_id'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    index('audit_events_occurred_at_idx').on(t.occurredAt),
    index('audit_events_workspace_occurred_idx').on(t.workspaceId, t.occurredAt),
    index('audit_events_target_idx').on(t.targetType, t.targetId),
    index('audit_events_actor_idx').on(t.actorId),
    index('audit_events_action_idx').on(t.action),
  ],
);

export type AuditEventRow = typeof auditEvents.$inferSelect;
