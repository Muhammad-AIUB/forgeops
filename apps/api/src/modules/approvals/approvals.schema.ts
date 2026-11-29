import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { APPROVAL_STATUSES, RISK_LEVELS } from '@forgeops/contracts';

/**
 * Approvals module table (ADR-007, ADR-009). One request per execution step; one decision only.
 * Execution, workflow and user references are stored identifiers plus snapshots, not foreign keys (ADR-003).
 */
export const approvalRequests = pgTable(
  'approval_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    executionId: uuid('execution_id').notNull(),
    workflowId: uuid('workflow_id').notNull(),
    workflowName: text('workflow_name').notNull(),
    versionNumber: integer('version_number').notNull(),
    stepId: text('step_id').notNull(),
    stepName: text('step_name').notNull(),
    activityType: text('activity_type').notNull(),
    risk: text('risk', { enum: RISK_LEVELS }).notNull(),
    simulated: boolean('simulated').notNull(),
    stepInputs: jsonb('step_inputs').$type<Record<string, unknown>>().notNull(),
    /** The execution's triggering user; may never decide this request (ADR-009). */
    requestedBy: uuid('requested_by').notNull(),
    status: text('status', { enum: APPROVAL_STATUSES }).notNull().default('PENDING'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    decidedBy: uuid('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    /** Rejection reason (required for REJECTED) or the system reason for EXPIRED/CANCELLED. */
    reason: text('reason'),
    comment: text('comment'),
  },
  (t) => [
    uniqueIndex('approval_requests_execution_step_uq').on(t.executionId, t.stepId),
    index('approval_requests_status_idx').on(t.status, t.requestedAt),
  ],
);

export type ApprovalRequestRow = typeof approvalRequests.$inferSelect;
