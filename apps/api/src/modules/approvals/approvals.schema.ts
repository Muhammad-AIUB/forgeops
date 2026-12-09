import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { APPROVAL_STATUSES, RISK_LEVELS, SIGNAL_DELIVERY_ERRORS } from '@forgeops/contracts';

/**
 * Approvals module table (ADR-007, ADR-009). One request per execution step; one decision only.
 * Execution, workflow and user references are stored identifiers plus snapshots, not foreign keys (ADR-003).
 *
 * Decision signal outbox (security review L4): a human decision commits first; the Temporal signal is sent
 * after the commit. `signal_delivered_at` stays NULL until Execution has signalled the interpreter (or
 * reported that the execution no longer waits for this approval), so a committed decision whose signal
 * failed is found again and redelivered (`ApprovalsService.redeliverPendingDecisions`).
 */
export const approvalRequests = pgTable(
  'approval_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Owning workspace (ADR-027): a stored identifier, no cross-module foreign key (ADR-003). Every read is scoped by it. */
    workspaceId: uuid('workspace_id').notNull(),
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
    /** When the decision signal reached Execution (signalled, or no longer needed). NULL = still to deliver. */
    signalDeliveredAt: timestamp('signal_delivered_at', { withTimezone: true }),
    /**
     * Delivery attempts claimed so far (post-commit attempt plus redeliveries). Counted when an attempt is
     * claimed, before Temporal is called (L4.1), so an attempt cut short by a crash still counts.
     */
    signalAttempts: integer('signal_attempts').notNull().default(0),
    /** When the latest attempt was claimed; with `signalAttempts` it sets the redelivery backoff. */
    signalLastAttemptAt: timestamp('signal_last_attempt_at', { withTimezone: true }),
    /**
     * Stable code of the latest failed attempt (L4.3), NULL if no attempt has failed. Kept after a later
     * success as history; only undelivered rows are reported. Never Temporal error text.
     */
    signalLastError: text('signal_last_error', { enum: SIGNAL_DELIVERY_ERRORS }),
  },
  (t) => [
    uniqueIndex('approval_requests_execution_step_uq').on(t.executionId, t.stepId),
    index('approval_requests_status_idx').on(t.status, t.requestedAt),
    index('approval_requests_workspace_status_idx').on(t.workspaceId, t.status, t.requestedAt),
    // Undelivered human decisions (the redelivery scan). Small: rows leave it once delivered.
    index('approval_requests_signal_pending_idx')
      .on(t.decidedAt)
      .where(sql`${t.status} in ('APPROVED', 'REJECTED') and ${t.signalDeliveredAt} is null`),
    // A human decision always names its decider.
    check('approval_requests_decided_by_check', sql`${t.status} not in ('APPROVED', 'REJECTED') or ${t.decidedBy} is not null`),
    check(
      'approval_requests_signal_last_error_check',
      sql`${t.signalLastError} is null or ${t.signalLastError} in ('TEMPORAL_UNAVAILABLE', 'WORKFLOW_UNAVAILABLE', 'EXECUTION_NOT_FOUND', 'UNKNOWN')`,
    ),
  ],
);

export type ApprovalRequestRow = typeof approvalRequests.$inferSelect;
