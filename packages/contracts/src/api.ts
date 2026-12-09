import { z } from 'zod';
import type { Permission, Role } from './permissions';
import { ROLES } from './permissions';
import type { ApprovalStatus, ExecutionStatus, FailureCategory, LogLevel, StepStatus } from './execution';
import { EXECUTION_STATUSES, APPROVAL_STATUSES } from './execution';
import type { RiskLevel, ActivityInputField, ActivityRetryPolicy, ActivityAvailability } from './activity-registry';
import { workflowDefinitionSchema, type DefinitionIssue, type WorkflowDefinition } from './workflow-definition';

/**
 * REST API contracts for /api/v1 (API_DESIGN.md, IMPLEMENTATION_PLAN.md §4).
 * Request schemas are validated on the server; the frontend reuses them for form feedback.
 * Dates are ISO-8601 strings.
 */

export const API_PREFIX = '/api/v1';
export const CSRF_COOKIE = 'forgeops_csrf';
export const CSRF_HEADER = 'x-csrf-token';
export const SESSION_COOKIE = 'forgeops_session';
export const IDEMPOTENCY_HEADER = 'idempotency-key';

// ---------- Common ----------
export interface ApiErrorBody {
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
  requestId?: string;
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

const sortOrder = z.enum(['asc', 'desc']).default('desc');
const uuid = z.string().uuid();
const optionalSearch = z.string().trim().max(200).optional();

// ---------- Identity ----------
export interface UserDto {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  active: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

/** The workspace a user belongs to (ADR-027). Every user belongs to exactly one. */
export interface WorkspaceDto {
  id: string;
  name: string;
}

export interface MeDto extends UserDto {
  permissions: Permission[];
  sessionExpiresAt: string;
  workspace: WorkspaceDto;
}

export const emailSchema = z.string().trim().toLowerCase().email().max(254);
export const passwordSchema = z
  .string()
  .min(12, 'Password must be at least 12 characters')
  .max(256, 'Password must be at most 256 characters');
export const displayNameSchema = z.string().trim().min(1).max(100);

export const loginRequestSchema = z.object({ email: emailSchema, password: z.string().min(1).max(256) }).strict();
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const workspaceNameSchema = z.string().trim().min(1).max(100);

/**
 * Self-service sign-up (ADR-027): creates a new account and its own workspace, with the new user as its Owner.
 * It never joins an existing workspace; joining a team is only by invitation (ADR-026).
 */
export const signupRequestSchema = z
  .object({ email: emailSchema, displayName: displayNameSchema, password: passwordSchema, workspaceName: workspaceNameSchema.optional() })
  .strict();
export type SignupRequest = z.infer<typeof signupRequestSchema>;

export const updateProfileRequestSchema = z.object({ displayName: displayNameSchema }).strict();
export type UpdateProfileRequest = z.infer<typeof updateProfileRequestSchema>;

export const changePasswordRequestSchema = z
  .object({ currentPassword: z.string().min(1).max(256), newPassword: passwordSchema })
  .strict()
  .refine((v) => v.currentPassword !== v.newPassword, {
    message: 'New password must differ from the current password',
    path: ['newPassword'],
  });
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;

export const createMemberRequestSchema = z
  .object({ email: emailSchema, displayName: displayNameSchema, role: z.enum(ROLES), initialPassword: passwordSchema })
  .strict();
export type CreateMemberRequest = z.infer<typeof createMemberRequestSchema>;

export const updateMemberRequestSchema = z
  .object({ displayName: displayNameSchema.optional(), role: z.enum(ROLES).optional() })
  .strict()
  .refine((v) => v.displayName !== undefined || v.role !== undefined, { message: 'Nothing to update' });
export type UpdateMemberRequest = z.infer<typeof updateMemberRequestSchema>;

export const listMembersQuerySchema = paginationQuerySchema.extend({
  q: optionalSearch,
  role: z.enum(ROLES).optional(),
  active: z.enum(['true', 'false']).optional(),
});

// ---------- Invitations (ADR-026) ----------
/** Derived, never stored (ADR-026 §2). ACCEPTED, REVOKED and EXPIRED are terminal. */
export const INVITATION_STATUSES = ['PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED'] as const;
export const invitationStatusSchema = z.enum(INVITATION_STATUSES);
export type InvitationStatus = z.infer<typeof invitationStatusSchema>;

/** Why a PENDING invitation cannot be accepted; computed when read, never stored (ADR-026 §6). */
export const INVITATION_BLOCKED_REASONS = ['EMAIL_TAKEN'] as const;
export type InvitationBlockedReason = (typeof INVITATION_BLOCKED_REASONS)[number];

/** API error codes of the invitation endpoints (ADR-026 §6, §8). */
export const INVITATION_INVALID = 'INVITATION_INVALID';
export const INVITATION_NOT_PENDING = 'INVITATION_NOT_PENDING';
export const INVITATION_LIMIT = 'INVITATION_LIMIT';
export const EMAIL_TAKEN = 'EMAIL_TAKEN';
/** 503: the acceptance transaction hit its lock or statement timeout and was rolled back; retrying is safe. */
export const INVITATION_BUSY = 'INVITATION_BUSY';
/** 503: the connection was lost while committing the acceptance; the account may or may not exist (ADR-026 §7). */
export const INVITATION_OUTCOME_UNKNOWN = 'INVITATION_OUTCOME_UNKNOWN';

/**
 * Raw invitation token: 32 random bytes, base64url, 43 characters (ADR-026 §3). The message is a fixed string so a
 * validation error never echoes the submitted value (§13).
 */
export const invitationTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Invalid invitation token');

export const createInvitationRequestSchema = z
  .object({ email: emailSchema, role: z.enum(ROLES), displayName: displayNameSchema.optional() })
  .strict();
export type CreateInvitationRequest = z.infer<typeof createInvitationRequestSchema>;

export const listInvitationsQuerySchema = paginationQuerySchema.extend({ status: invitationStatusSchema.optional() });
export type ListInvitationsQuery = z.infer<typeof listInvitationsQuerySchema>;

const isoDateTime = z.string().datetime({ offset: true });

/** Never carries the token or its hash (ADR-026 §6, §13). */
export const invitationDtoSchema = z
  .object({
    id: uuid,
    email: z.string(),
    displayName: z.string().nullable(),
    role: z.enum(ROLES),
    status: invitationStatusSchema,
    blockedReason: z.enum(INVITATION_BLOCKED_REASONS).nullable(),
    invitedBy: z.object({ id: uuid, displayName: z.string() }).strict(),
    createdAt: isoDateTime,
    expiresAt: isoDateTime,
    acceptedAt: isoDateTime.nullable(),
    revokedAt: isoDateTime.nullable(),
  })
  .strict();
export type InvitationDto = z.infer<typeof invitationDtoSchema>;

/** Response of POST /members/invitations: the only response that ever contains the raw token (ADR-026 §3). */
export interface CreateInvitationResponse {
  invitation: InvitationDto;
  token: string;
}

export const previewInvitationRequestSchema = z.object({ token: invitationTokenSchema }).strict();
export type PreviewInvitationRequest = z.infer<typeof previewInvitationRequestSchema>;

export const invitationPreviewDtoSchema = z
  .object({ email: z.string(), displayName: z.string().nullable(), role: z.enum(ROLES), expiresAt: isoDateTime })
  .strict();
export type InvitationPreviewDto = z.infer<typeof invitationPreviewDtoSchema>;

export const acceptInvitationRequestSchema = z
  .object({ token: invitationTokenSchema, displayName: displayNameSchema, password: passwordSchema })
  .strict();
export type AcceptInvitationRequest = z.infer<typeof acceptInvitationRequestSchema>;

/** No session is created on acceptance (ADR-026 §7, owner decision 4). */
export interface AcceptInvitationResponse {
  email: string;
}

// ---------- Projects ----------
export interface RepositoryMetadata {
  provider: 'github' | 'gitlab' | 'bitbucket' | 'other';
  url: string;
  defaultBranch: string;
}

export interface ProjectDto {
  id: string;
  name: string;
  slug: string;
  description: string;
  repository: RepositoryMetadata | null;
  /** Always `not_configured` in the MVP: no external integration exists (ADR-022). */
  integrationStatus: 'not_configured';
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export const repositoryMetadataSchema = z
  .object({
    provider: z.enum(['github', 'gitlab', 'bitbucket', 'other']),
    url: z.string().trim().url().max(500).refine((u) => u.startsWith('https://'), 'Repository URL must use https'),
    defaultBranch: z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9._/-]+$/),
  })
  .strict();

export const createProjectRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    slug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'Slug must be 2–63 lowercase letters, digits or dashes'),
    description: z.string().trim().max(2000).default(''),
    repository: repositoryMetadataSchema.nullable().default(null),
  })
  .strict();
export type CreateProjectRequest = z.input<typeof createProjectRequestSchema>;

export const updateProjectRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(2000).optional(),
    repository: repositoryMetadataSchema.nullable().optional(),
  })
  .strict();
export type UpdateProjectRequest = z.infer<typeof updateProjectRequestSchema>;

export const listProjectsQuerySchema = paginationQuerySchema.extend({
  q: optionalSearch,
  archived: z.enum(['true', 'false', 'all']).default('false'),
  sort: z.enum(['name', 'createdAt', 'updatedAt']).default('updatedAt'),
  order: sortOrder,
});

// ---------- Activity Registry ----------
export interface ActivityDto {
  type: string;
  version: number;
  displayName: string;
  description: string;
  category: string;
  risk: RiskLevel;
  approvalRequired: boolean;
  simulated: boolean;
  timeoutSeconds: number;
  retry: ActivityRetryPolicy;
  availability: ActivityAvailability;
  inputFields: ActivityInputField[];
  inputJsonSchema: unknown;
  resultJsonSchema: unknown;
}

export interface ActivityCatalogDto {
  registryVersion: string;
  items: ActivityDto[];
}

// ---------- Workflows ----------
export type WorkflowVersionStatus = 'DRAFT' | 'PUBLISHED';

export interface WorkflowSummaryDto {
  id: string;
  name: string;
  description: string;
  projectId: string | null;
  projectName: string | null;
  archived: boolean;
  latestPublishedVersionId: string | null;
  latestPublishedVersionNumber: number | null;
  hasDraft: boolean;
  stepCount: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface WorkflowVersionDto {
  id: string;
  workflowId: string;
  status: WorkflowVersionStatus;
  /** Assigned by the server on publish (ADR-005); null for drafts. */
  versionNumber: number | null;
  /**
   * Optimistic-concurrency revision of the draft (starts at 1; every successful save adds 1). A published
   * version keeps the revision it was published at. Clients send it back as `expectedRevision`.
   */
  revision: number;
  definition: WorkflowDefinition;
  registryVersion: string | null;
  createdAt: string;
  createdBy: string;
  publishedAt: string | null;
  publishedBy: string | null;
  changeNote: string | null;
}

export interface WorkflowDetailDto extends WorkflowSummaryDto {
  draft: WorkflowVersionDto | null;
  latestPublished: WorkflowVersionDto | null;
}

export const createWorkflowRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(2000).default(''),
    projectId: uuid.nullable().default(null),
  })
  .strict();
export type CreateWorkflowRequest = z.input<typeof createWorkflowRequestSchema>;

export const updateWorkflowRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(2000).optional(),
    projectId: uuid.nullable().optional(),
  })
  .strict();
export type UpdateWorkflowRequest = z.infer<typeof updateWorkflowRequestSchema>;

// ---------- Draft revisions (optimistic concurrency) ----------
/** Draft revisions start at 1 and grow by 1 on every successful save. */
export const draftRevisionSchema = z.number().int().min(1).max(2_147_483_647);

/** Stable error code for a stale draft save or publish (HTTP 409). */
export const DRAFT_REVISION_CONFLICT = 'DRAFT_REVISION_CONFLICT';

/**
 * `details` of a 409 DRAFT_REVISION_CONFLICT. `current*` describe the draft on the server right now
 * (both null when the workflow has no draft, e.g. it was published or discarded meanwhile).
 */
export const draftRevisionConflictDetailsSchema = z
  .object({
    expectedDraftId: uuid.nullable(),
    expectedRevision: draftRevisionSchema.nullable(),
    currentDraftId: uuid.nullable(),
    currentRevision: draftRevisionSchema.nullable(),
  })
  .strict();
export type DraftRevisionConflictDetails = z.infer<typeof draftRevisionConflictDetailsSchema>;

/**
 * Save the draft. The client names the draft and revision it edited (from the last server response):
 * - `draftId` + `expectedRevision`: update that draft only if it is still at that revision;
 * - both null: the client saw no draft; create one (revision 1) only if none exists.
 * Anything else is rejected with 409 DRAFT_REVISION_CONFLICT and nothing is written.
 */
export const saveDraftRequestSchema = z
  .object({
    definition: workflowDefinitionSchema,
    draftId: uuid.nullable(),
    expectedRevision: draftRevisionSchema.nullable(),
  })
  .strict()
  .refine((b) => (b.draftId === null) === (b.expectedRevision === null), {
    message: 'draftId and expectedRevision must both be set or both be null',
    path: ['expectedRevision'],
  });
export type SaveDraftRequest = z.infer<typeof saveDraftRequestSchema>;

export const publishVersionRequestSchema = z
  .object({
    /** Optimistic concurrency: the draft id and revision the user reviewed. */
    draftId: uuid,
    expectedRevision: draftRevisionSchema,
    changeNote: z.string().trim().max(500).optional(),
  })
  .strict();
export type PublishVersionRequest = z.infer<typeof publishVersionRequestSchema>;

/**
 * Query of `DELETE /workflows/:id/draft`: the draft id and revision the client is discarding. A newer
 * revision (someone else saved meanwhile) is not deleted: 409 DRAFT_REVISION_CONFLICT.
 */
export const discardDraftQuerySchema = z
  .object({
    draftId: uuid,
    expectedRevision: z.coerce.number().pipe(draftRevisionSchema),
  })
  .strict();
export type DiscardDraftQuery = z.infer<typeof discardDraftQuerySchema>;

export const duplicateWorkflowRequestSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict();

export interface DefinitionValidationDto {
  valid: boolean;
  issues: DefinitionIssue[];
}

export const listWorkflowsQuerySchema = paginationQuerySchema.extend({
  q: optionalSearch,
  projectId: uuid.optional(),
  archived: z.enum(['true', 'false', 'all']).default('false'),
  sort: z.enum(['name', 'createdAt', 'updatedAt']).default('updatedAt'),
  order: sortOrder,
});

// ---------- Executions ----------
export interface ExecutionSummaryDto {
  id: string;
  workflowId: string;
  workflowName: string;
  workflowVersionId: string;
  versionNumber: number;
  projectId: string | null;
  status: ExecutionStatus;
  triggeredBy: string;
  triggeredByName: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  failureCategory: FailureCategory | null;
  failureReason: string | null;
  currentStepId: string | null;
  stepCount: number;
  completedStepCount: number;
}

export interface ExecutionStepDto {
  stepId: string;
  index: number;
  name: string;
  activityType: string;
  activityVersion: number;
  approvalRequired: boolean;
  status: StepStatus;
  attempt: number;
  startedAt: string | null;
  completedAt: string | null;
  output: unknown;
  failureCategory: FailureCategory | null;
  failureReason: string | null;
}

export interface ExecutionDetailDto extends ExecutionSummaryDto {
  steps: ExecutionStepDto[];
  cancelRequestedBy: string | null;
  cancelRequestedAt: string | null;
  pendingApprovalId: string | null;
}

export interface ExecutionLogDto {
  id: string;
  executionId: string;
  stepId: string | null;
  level: LogLevel;
  message: string;
  createdAt: string;
}

export interface ExecutionLogPageDto {
  items: ExecutionLogDto[];
  /** Pass as `afterId` to fetch newer entries; null when there are none yet. */
  nextAfterId: string | null;
}

export const startExecutionRequestSchema = z.object({ workflowVersionId: uuid }).strict();
export type StartExecutionRequest = z.infer<typeof startExecutionRequestSchema>;

export interface StartExecutionResponse {
  executionId: string;
  workflowVersionId: string;
}

export const listExecutionsQuerySchema = paginationQuerySchema.extend({
  status: z.enum(EXECUTION_STATUSES).optional(),
  workflowId: uuid.optional(),
  projectId: uuid.optional(),
  triggeredBy: uuid.optional(),
  sort: z.enum(['createdAt', 'completedAt']).default('createdAt'),
  order: sortOrder,
});

export const listExecutionLogsQuerySchema = z.object({
  afterId: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

// ---------- Approvals ----------
export interface ApprovalDto {
  id: string;
  executionId: string;
  workflowId: string;
  workflowName: string;
  versionNumber: number;
  stepId: string;
  stepName: string;
  activityType: string;
  risk: RiskLevel;
  simulated: boolean;
  stepInputs: Record<string, unknown>;
  requestedBy: string;
  requestedByName: string;
  status: ApprovalStatus;
  requestedAt: string;
  expiresAt: string;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  reason: string | null;
  /** True when the current user may approve (Owner, not the initiator, still pending). */
  canDecide: boolean;
  cannotDecideReason: string | null;
}

export const listApprovalsQuerySchema = paginationQuerySchema.extend({
  status: z.enum(APPROVAL_STATUSES).optional(),
  executionId: uuid.optional(),
});

export const approveRequestSchema = z.object({ comment: z.string().trim().max(1000).optional() }).strict();
export const rejectRequestSchema = z.object({ reason: z.string().trim().min(3, 'A rejection reason is required').max(1000) }).strict();

// ---------- Approval signal delivery (L4.3) ----------
/**
 * Why the latest delivery attempt of a committed decision failed. Stable codes only: no Temporal error text,
 * addresses or identifiers. WORKFLOW_UNAVAILABLE and EXECUTION_NOT_FOUND cannot be fixed by retrying alone.
 */
export const SIGNAL_DELIVERY_ERRORS = ['TEMPORAL_UNAVAILABLE', 'WORKFLOW_UNAVAILABLE', 'EXECUTION_NOT_FOUND', 'UNKNOWN'] as const;
export type SignalDeliveryError = (typeof SIGNAL_DELIVERY_ERRORS)[number];

/** Why an undelivered decision needs an operator to look at it (several can apply). */
export const SIGNAL_ATTENTION_REASONS = ['stuck', 'repeated_failures', 'workflow_unavailable'] as const;
export type SignalAttentionReason = (typeof SIGNAL_ATTENTION_REASONS)[number];

/** A committed APPROVED / REJECTED decision whose signal has not been confirmed yet. No step inputs, reason or comment. */
export interface PendingSignalDeliveryDto {
  approvalId: string;
  executionId: string;
  workflowId: string;
  workflowName: string;
  stepId: string;
  stepName: string;
  decision: 'APPROVED' | 'REJECTED';
  decidedAt: string;
  /** Seconds since the decision committed. */
  ageSeconds: number;
  /** Claimed delivery attempts so far. */
  attempts: number;
  lastAttemptAt: string | null;
  /** Earliest time the automatic redelivery scan may try again (it runs every 15 s). */
  nextAttemptAt: string;
  lastError: SignalDeliveryError | null;
  /** Empty while the decision is retrying normally. */
  attention: SignalAttentionReason[];
}

export interface SignalDeliverySummaryDto {
  /** Committed decisions whose signal is not confirmed yet. */
  pending: number;
  /** Pending decisions with at least one attention reason. */
  attention: number;
  stuck: number;
  repeatedFailures: number;
  workflowUnavailable: number;
  oldestPendingAgeSeconds: number | null;
  maxAttempts: number;
  thresholds: { stuckAfterSeconds: number; attentionAttempts: number };
  checkedAt: string;
}

export interface SignalDeliveryOverviewDto extends Page<PendingSignalDeliveryDto> {
  summary: SignalDeliverySummaryDto;
}

export const listSignalDeliveriesQuerySchema = paginationQuerySchema.extend({
  /** true: only decisions that need attention. */
  attention: z.enum(['true', 'false']).optional(),
});

export const SIGNAL_RETRY_RESULTS = ['delivered', 'not_needed', 'failed', 'in_progress', 'not_eligible'] as const;
export type SignalRetryResult = (typeof SIGNAL_RETRY_RESULTS)[number];

/** Outcome of an operator retry. It only redelivers the decision already committed; it never changes it. */
export interface SignalRetryResultDto {
  approvalId: string;
  result: SignalRetryResult;
  detail: string;
  /** Set when result is `failed`. */
  error: SignalDeliveryError | null;
  /** Set when result is `not_eligible`. */
  ineligibleReason: 'NOT_DECIDED' | 'ALREADY_DELIVERED' | null;
  /** Claimed attempts after this request. */
  attempts: number;
  delivered: boolean;
}

// ---------- Orchestration reconciliation (L4.4, ADR-023) ----------
/** Lifecycle of an execution's Temporal workflow, as far as ForgeOps reports it. No Temporal identifiers. */
export const ORCHESTRATION_WORKFLOW_STATES = [
  'running',
  'completed',
  'failed',
  'cancelled',
  'terminated',
  'timed_out',
  'continued_as_new',
  'not_found',
  'unknown',
] as const;
export type OrchestrationWorkflowState = (typeof ORCHESTRATION_WORKFLOW_STATES)[number];

export const RECONCILIATION_OUTCOMES = ['reconciled_failed', 'reconciled_cancelled', 'already_terminal', 'workflow_running', 'deferred'] as const;
export type ReconciliationOutcome = (typeof RECONCILIATION_OUTCOMES)[number];

/** Why reconciliation left the execution unchanged although it is not known to be healthy. */
export const RECONCILIATION_DEFER_REASONS = [
  'TEMPORAL_UNAVAILABLE',
  'NOT_STARTED',
  'NOT_FOUND_UNCONFIRMED',
  'SUSPECTED_MISCONFIGURATION',
  'WORKFLOW_COMPLETED',
  'UNKNOWN_STATUS',
] as const;
export type ReconciliationDeferReason = (typeof RECONCILIATION_DEFER_REASONS)[number];

export interface ExecutionReconciliationDto {
  executionId: string;
  outcome: ReconciliationOutcome;
  /** null when the workflow could not be inspected (Temporal unavailable) or was never started. */
  workflowState: OrchestrationWorkflowState | null;
  deferReason: ReconciliationDeferReason | null;
  /** Execution status after this request. */
  executionStatus: ExecutionStatus;
  /** True when an operator still has to investigate (deferred for a reason retrying will not fix). */
  manualInterventionRequired: boolean;
  detail: string;
}

// ---------- Audit ----------
export interface AuditEventDto {
  id: string;
  occurredAt: string;
  actorId: string | null;
  actorName: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  outcome: 'success' | 'failure' | 'denied';
  severity: 'info' | 'warning' | 'security';
  requestId: string | null;
  metadata: Record<string, unknown>;
}

export const listAuditEventsQuerySchema = paginationQuerySchema.extend({
  actorId: uuid.optional(),
  action: z.string().max(100).optional(),
  targetType: z.string().max(50).optional(),
  targetId: z.string().max(100).optional(),
  severity: z.enum(['info', 'warning', 'security']).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});

// ---------- Notifications ----------
export const NOTIFICATION_KINDS = [
  'execution.completed',
  'execution.failed',
  'approval.requested',
  'approval.approved',
  'approval.rejected',
  'system.health',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface NotificationDto {
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  /** In-app route, e.g. /executions/<id> or /approvals/<id>. */
  link: string | null;
  createdAt: string;
  readAt: string | null;
}

export const listNotificationsQuerySchema = paginationQuerySchema.extend({
  unread: z.enum(['true', 'false']).optional(),
});

// ---------- Dashboard ----------
export interface DashboardSummaryDto {
  generatedAt: string;
  workflows: { total: number; active: number; archived: number };
  executions: {
    total: number;
    byStatus: Record<ExecutionStatus, number>;
    running: number;
    succeeded: number;
    failed: number;
  };
  pendingApprovals: number;
  /** Daily counts for the last 14 days (UTC days). */
  trend: Array<{ date: string; completed: number; failed: number; other: number }>;
  recentExecutions: ExecutionSummaryDto[];
  recentFailures: ExecutionSummaryDto[];
  health: SystemHealthDto['status'];
}

// ---------- System ----------
export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy';

export interface ComponentHealthDto {
  name: 'database' | 'temporal' | 'control-plane-worker' | 'worker-runtime' | 'activity-registry' | 'approval-signal-delivery';
  status: 'up' | 'down' | 'unknown';
  detail: string;
  latencyMs: number | null;
  checkedAt: string;
}

export interface SystemHealthDto {
  status: HealthStatus;
  components: ComponentHealthDto[];
}

export interface SystemInfoDto {
  version: string;
  commit: string | null;
  nodeVersion: string;
  environment: string;
  registryVersion: string;
  temporalNamespace: string;
  /** Explicit statement that the deployment is a local development setup. */
  deploymentNote: string;
}
