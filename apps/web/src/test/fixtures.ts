import {
  ACTIVITY_REGISTRY,
  REGISTRY_VERSION,
  permissionsFor,
  type ActivityCatalogDto,
  type ApprovalDto,
  type DashboardSummaryDto,
  type ExecutionDetailDto,
  type MeDto,
  type Role,
  type WorkflowDetailDto,
} from '@forgeops/contracts';

// Test-only fixtures. Production code never uses these.
export const OWNER_ID = '11111111-1111-4111-8111-111111111111';
export const OPERATOR_ID = '22222222-2222-4222-8222-222222222222';
export const WORKFLOW_ID = '33333333-3333-4333-8333-333333333333';
export const VERSION_ID = '44444444-4444-4444-8444-444444444444';
export const EXECUTION_ID = '55555555-5555-4555-8555-555555555555';
export const APPROVAL_ID = '66666666-6666-4666-8666-666666666666';
export const DRAFT_ID = '77777777-7777-4777-8777-777777777777';

export function makeMe(role: Role = 'OWNER'): MeDto {
  return {
    id: role === 'OWNER' ? OWNER_ID : OPERATOR_ID,
    email: role === 'OWNER' ? 'owner@example.test' : 'operator@example.test',
    displayName: role === 'OWNER' ? 'Olivia Owner' : 'Oscar Operator',
    role,
    active: true,
    createdAt: '2026-11-01T00:00:00.000Z',
    lastLoginAt: '2026-11-30T08:00:00.000Z',
    permissions: permissionsFor(role),
    sessionExpiresAt: '2026-11-30T20:00:00.000Z',
    workspace: { id: '00000000-0000-4000-8000-00000000a001', name: 'Acme platform' },
  };
}

/** The catalog as the API serves it, derived from the shared Registry. */
export function makeCatalog(): ActivityCatalogDto {
  return {
    registryVersion: REGISTRY_VERSION,
    items: ACTIVITY_REGISTRY.map((a) => ({
      type: a.type,
      version: a.version,
      displayName: a.displayName,
      description: a.description,
      category: a.category,
      risk: a.risk,
      approvalRequired: a.approvalRequired,
      simulated: a.simulated,
      timeoutSeconds: a.timeoutSeconds,
      retry: a.retry,
      availability: a.availability,
      inputFields: [...a.inputFields],
      inputJsonSchema: {},
      resultJsonSchema: {},
    })),
  };
}

export function makeWorkflow(overrides: Partial<WorkflowDetailDto> = {}): WorkflowDetailDto {
  return {
    id: WORKFLOW_ID,
    name: 'Release checks',
    description: 'Pre-release verification',
    projectId: null,
    projectName: null,
    archived: false,
    latestPublishedVersionId: null,
    latestPublishedVersionNumber: null,
    hasDraft: false,
    stepCount: 0,
    createdAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-29T00:00:00.000Z',
    createdBy: OWNER_ID,
    draft: null,
    latestPublished: null,
    ...overrides,
  };
}

export function makeExecution(overrides: Partial<ExecutionDetailDto> = {}): ExecutionDetailDto {
  return {
    id: EXECUTION_ID,
    workflowId: WORKFLOW_ID,
    workflowName: 'Release checks',
    workflowVersionId: VERSION_ID,
    versionNumber: 3,
    projectId: null,
    status: 'RUNNING',
    triggeredBy: OPERATOR_ID,
    triggeredByName: 'Oscar Operator',
    createdAt: '2026-11-30T09:00:00.000Z',
    startedAt: '2026-11-30T09:00:01.000Z',
    completedAt: null,
    durationMs: null,
    failureCategory: null,
    failureReason: null,
    currentStepId: 'wait',
    stepCount: 2,
    completedStepCount: 1,
    steps: [
      {
        stepId: 'log-message',
        index: 0,
        name: 'Log start',
        activityType: 'core.log-message',
        activityVersion: 1,
        approvalRequired: false,
        status: 'SUCCEEDED',
        attempt: 1,
        startedAt: '2026-11-30T09:00:01.000Z',
        completedAt: '2026-11-30T09:00:02.000Z',
        output: { logged: true, length: 5 },
        failureCategory: null,
        failureReason: null,
      },
      {
        stepId: 'wait',
        index: 1,
        name: 'Wait a moment',
        activityType: 'core.wait',
        activityVersion: 1,
        approvalRequired: false,
        status: 'RUNNING',
        attempt: 1,
        startedAt: '2026-11-30T09:00:02.000Z',
        completedAt: null,
        output: null,
        failureCategory: null,
        failureReason: null,
      },
    ],
    cancelRequestedBy: null,
    cancelRequestedAt: null,
    pendingApprovalId: null,
    ...overrides,
  };
}

export function makeApproval(overrides: Partial<ApprovalDto> = {}): ApprovalDto {
  return {
    id: APPROVAL_ID,
    executionId: EXECUTION_ID,
    workflowId: WORKFLOW_ID,
    workflowName: 'Release checks',
    versionNumber: 3,
    stepId: 'deploy',
    stepName: 'Deploy to staging',
    activityType: 'release.simulated-deploy',
    risk: 'high',
    simulated: true,
    stepInputs: { environment: 'staging', version: 'v1.4.2' },
    requestedBy: OPERATOR_ID,
    requestedByName: 'Oscar Operator',
    status: 'PENDING',
    requestedAt: '2026-11-30T09:00:00.000Z',
    expiresAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
    decidedBy: null,
    decidedByName: null,
    decidedAt: null,
    reason: null,
    canDecide: true,
    cannotDecideReason: null,
    ...overrides,
  };
}

export function makeDashboard(overrides: Partial<DashboardSummaryDto> = {}): DashboardSummaryDto {
  return {
    generatedAt: '2026-11-30T09:00:00.000Z',
    workflows: { total: 3, active: 2, archived: 1 },
    executions: {
      total: 10,
      byStatus: { QUEUED: 0, RUNNING: 1, WAITING_FOR_APPROVAL: 1, COMPLETED: 6, FAILED: 2, CANCELLING: 0, CANCELLED: 0, TIMED_OUT: 0 },
      running: 2,
      succeeded: 6,
      failed: 2,
    },
    pendingApprovals: 1,
    trend: Array.from({ length: 14 }, (_, i) => ({
      date: new Date(Date.UTC(2026, 10, 17 + i)).toISOString().slice(0, 10),
      completed: i % 3,
      failed: i % 5 === 0 ? 1 : 0,
      other: 0,
    })),
    recentExecutions: [],
    recentFailures: [],
    health: 'healthy',
    ...overrides,
  };
}

export const emptyPage = { items: [], page: 1, pageSize: 20, total: 0 };

/** Handlers every signed-in page needs (session, badges). */
export function baseHandlers(role: Role = 'OWNER'): Record<string, unknown> {
  return {
    'GET /auth/me': makeMe(role),
    'GET /notifications/unread-count': { count: 0 },
    'GET /approvals': emptyPage,
  };
}
