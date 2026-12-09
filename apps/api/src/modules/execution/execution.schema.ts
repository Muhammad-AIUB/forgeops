import { sql } from 'drizzle-orm';
import { bigint, boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import {
  EXECUTION_STATUSES,
  FAILURE_CATEGORIES,
  LOG_LEVELS,
  STEP_STATUSES,
  type ExecutionSnapshot,
} from '@forgeops/contracts';

/**
 * Execution module tables (DATA_ARCHITECTURE.md §2, §5, §8; ADR-001, ADR-004, ADR-005).
 * Only the Execution module reads or writes them. Workflow, project, user and approval references are
 * stored identifiers, never cross-module foreign keys (ADR-003). Foreign keys inside this module are allowed.
 */
export const executions = pgTable(
  'executions',
  {
    id: uuid('id').primaryKey(),
    /** Owning workspace (ADR-027): a stored identifier, no cross-module foreign key (ADR-003). Every read is scoped by it. */
    workspaceId: uuid('workspace_id').notNull(),
    workflowId: uuid('workflow_id').notNull(),
    workflowVersionId: uuid('workflow_version_id').notNull(),
    versionNumber: integer('version_number').notNull(),
    /** Name at start time (snapshot); later renames do not change history. */
    workflowName: text('workflow_name').notNull(),
    projectId: uuid('project_id'),
    /** Immutable, secret-free definition snapshot passed to the interpreter (ADR-004 F5). */
    snapshot: jsonb('snapshot').$type<ExecutionSnapshot>().notNull(),
    status: text('status', { enum: EXECUTION_STATUSES }).notNull(),
    triggeredBy: uuid('triggered_by').notNull(),
    /** Internal only; never returned by the API (API_DESIGN.md §7). */
    temporalWorkflowId: text('temporal_workflow_id'),
    idempotencyKey: text('idempotency_key'),
    failureCategory: text('failure_category', { enum: FAILURE_CATEGORIES }),
    failureReason: text('failure_reason'),
    currentStepId: text('current_step_id'),
    /** Approval request the execution is waiting on (set by markWaitingForApproval, cleared on resume/terminal). */
    pendingApprovalId: uuid('pending_approval_id'),
    /** Number of log entries stored, used to enforce the per-execution bound atomically. */
    logCount: integer('log_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    cancelRequestedBy: uuid('cancel_requested_by'),
    cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('executions_idempotency_uq').on(t.triggeredBy, t.idempotencyKey).where(sql`${t.idempotencyKey} is not null`),
    index('executions_status_idx').on(t.status),
    index('executions_created_idx').on(t.createdAt),
    index('executions_workspace_created_idx').on(t.workspaceId, t.createdAt),
    index('executions_workflow_idx').on(t.workflowId),
    index('executions_project_idx').on(t.projectId),
  ],
);

export const executionSteps = pgTable(
  'execution_steps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    executionId: uuid('execution_id')
      .notNull()
      .references(() => executions.id, { onDelete: 'cascade' }),
    stepId: text('step_id').notNull(),
    index: integer('index').notNull(),
    name: text('name').notNull(),
    activityType: text('activity_type').notNull(),
    activityVersion: integer('activity_version').notNull(),
    approvalRequired: boolean('approval_required').notNull(),
    status: text('status', { enum: STEP_STATUSES }).notNull(),
    /** Interpreter-level logical attempt (ADR-001 F6); 0 until the step first runs. */
    attempt: integer('attempt').notNull().default(0),
    /** Set by resumeAfterApproval; an approval-required step cannot run before it (defence in depth). */
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    output: jsonb('output'),
    failureCategory: text('failure_category', { enum: FAILURE_CATEGORIES }),
    failureReason: text('failure_reason'),
  },
  (t) => [uniqueIndex('execution_steps_step_uq').on(t.executionId, t.stepId)],
);

/** First-wins record of each logical step attempt result. Key: executionId + stepId + attempt (ADR-001). */
export const executionStepResults = pgTable(
  'execution_step_results',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    executionId: uuid('execution_id')
      .notNull()
      .references(() => executions.id, { onDelete: 'cascade' }),
    stepId: text('step_id').notNull(),
    attempt: integer('attempt').notNull(),
    outcome: text('outcome', { enum: ['succeeded', 'failed'] }).notNull(),
    output: jsonb('output'),
    failureCategory: text('failure_category', { enum: FAILURE_CATEGORIES }),
    failureReason: text('failure_reason'),
    /** SHA-256 of the canonical result, used to classify duplicates as identical or conflicting. */
    resultHash: text('result_hash').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('execution_step_results_key_uq').on(t.executionId, t.stepId, t.attempt)],
);

/** Bounded execution log (DATA_ARCHITECTURE.md §8). The numeric id is the pagination cursor. */
export const executionLogs = pgTable(
  'execution_logs',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    executionId: uuid('execution_id')
      .notNull()
      .references(() => executions.id, { onDelete: 'cascade' }),
    stepId: text('step_id'),
    level: text('level', { enum: LOG_LEVELS }).notNull(),
    message: text('message').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('execution_logs_execution_created_idx').on(t.executionId, t.createdAt),
    index('execution_logs_execution_id_idx').on(t.executionId, t.id),
  ],
);

export type ExecutionRow = typeof executions.$inferSelect;
export type ExecutionStepRow = typeof executionSteps.$inferSelect;
export type ExecutionStepResultRow = typeof executionStepResults.$inferSelect;
export type ExecutionLogRow = typeof executionLogs.$inferSelect;
