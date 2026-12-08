import { useCallback } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  isTerminalExecutionStatus,
  type ActivityCatalogDto,
  type ActivityDto,
  type ApprovalDto,
  type ApprovalStatus,
  type AuditEventDto,
  type CreateInvitationRequest,
  type CreateInvitationResponse,
  type CreateMemberRequest,
  type InvitationDto,
  type InvitationStatus,
  type CreateProjectRequest,
  type CreateWorkflowRequest,
  type DashboardSummaryDto,
  type DefinitionValidationDto,
  type ExecutionDetailDto,
  type ExecutionStatus,
  type ExecutionSummaryDto,
  type MeDto,
  type NotificationDto,
  type Page,
  type ProjectDto,
  type PublishVersionRequest,
  type Role,
  type StartExecutionResponse,
  type SystemHealthDto,
  type SystemInfoDto,
  type UpdateMemberRequest,
  type UpdateProjectRequest,
  type UpdateWorkflowRequest,
  type UserDto,
  type WorkflowDefinition,
  type WorkflowDetailDto,
  type WorkflowSummaryDto,
  type WorkflowVersionDto,
  type SaveDraftRequest,
  type DiscardDraftQuery,
} from '@forgeops/contracts';
import { api, itemsOf, newIdempotencyKey } from '../lib/api';

export const POLL = {
  execution: 3_000,
  notifications: 30_000,
  approvalsBadge: 30_000,
  health: 30_000,
} as const;

export const keys = {
  me: ['auth', 'me'] as const,
  projects: (params?: object) => ['projects', 'list', params ?? {}] as const,
  project: (id: string) => ['projects', 'detail', id] as const,
  workflows: (params?: object) => ['workflows', 'list', params ?? {}] as const,
  workflow: (id: string) => ['workflows', 'detail', id] as const,
  versions: (id: string) => ['workflows', 'detail', id, 'versions'] as const,
  version: (id: string, versionId: string) => ['workflows', 'detail', id, 'versions', versionId] as const,
  activities: ['activities'] as const,
  activity: (type: string) => ['activities', type] as const,
  executions: (params?: object) => ['executions', 'list', params ?? {}] as const,
  execution: (id: string) => ['executions', 'detail', id] as const,
  approvals: (params?: object) => ['approvals', 'list', params ?? {}] as const,
  approval: (id: string) => ['approvals', 'detail', id] as const,
  pendingApprovals: ['approvals', 'pending-count'] as const,
  audit: (params?: object) => ['audit', params ?? {}] as const,
  notifications: (params?: object) => ['notifications', 'list', params ?? {}] as const,
  unreadCount: ['notifications', 'unread-count'] as const,
  dashboard: ['dashboard'] as const,
  health: ['system', 'health'] as const,
  info: ['system', 'info'] as const,
  members: (params?: object) => ['members', params ?? {}] as const,
  invitations: (params?: object) => ['invitations', params ?? {}] as const,
};

type Params = Record<string, string | number | boolean | undefined>;

// ---------- Projects ----------
export interface ProjectListParams extends Params {
  page: number;
  pageSize: number;
  q?: string;
  archived?: 'true' | 'false' | 'all';
  sort?: 'name' | 'createdAt' | 'updatedAt';
  order?: 'asc' | 'desc';
}

export function useProjects(params: ProjectListParams, enabled = true) {
  return useQuery({
    queryKey: keys.projects(params),
    queryFn: ({ signal }) => api.get<Page<ProjectDto>>('/projects', params, { signal }),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useProject(id: string) {
  return useQuery({ queryKey: keys.project(id), queryFn: ({ signal }) => api.get<ProjectDto>(`/projects/${id}`, undefined, { signal }) });
}

export function useCreateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateProjectRequest) => api.post<ProjectDto>('/projects', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['projects'] }),
  });
}

export function useUpdateProject(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateProjectRequest) => api.patch<ProjectDto>(`/projects/${id}`, body),
    onSuccess: (data) => {
      qc.setQueryData(keys.project(id), data);
      return qc.invalidateQueries({ queryKey: ['projects', 'list'] });
    },
  });
}

export function useProjectArchive(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: 'archive' | 'restore') => api.post<ProjectDto>(`/projects/${id}/${action}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['projects'] }),
  });
}

// ---------- Activities ----------
export function useActivities() {
  return useQuery({
    queryKey: keys.activities,
    queryFn: ({ signal }) => api.get<ActivityCatalogDto>('/activities', undefined, { signal }),
    staleTime: 5 * 60_000,
  });
}

export function useActivity(type: string) {
  return useQuery({
    queryKey: keys.activity(type),
    queryFn: ({ signal }) => api.get<ActivityDto>(`/activities/${encodeURIComponent(type)}`, undefined, { signal }),
    staleTime: 5 * 60_000,
  });
}

// ---------- Workflows ----------
export interface WorkflowListParams extends Params {
  page: number;
  pageSize: number;
  q?: string;
  projectId?: string;
  archived?: 'true' | 'false' | 'all';
  sort?: 'name' | 'createdAt' | 'updatedAt';
  order?: 'asc' | 'desc';
}

export function useWorkflows(params: WorkflowListParams, enabled = true) {
  return useQuery({
    queryKey: keys.workflows(params),
    queryFn: ({ signal }) => api.get<Page<WorkflowSummaryDto>>('/workflows', params, { signal }),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useWorkflow(id: string) {
  return useQuery({ queryKey: keys.workflow(id), queryFn: ({ signal }) => api.get<WorkflowDetailDto>(`/workflows/${id}`, undefined, { signal }) });
}

export function useWorkflowVersions(id: string, enabled = true) {
  return useQuery({
    queryKey: keys.versions(id),
    queryFn: async ({ signal }) =>
      itemsOf(await api.get<WorkflowVersionDto[] | Page<WorkflowVersionDto>>(`/workflows/${id}/versions`, { pageSize: 100 }, { signal })),
    enabled,
  });
}

export function useWorkflowVersion(id: string, versionId: string) {
  return useQuery({
    queryKey: keys.version(id, versionId),
    queryFn: ({ signal }) => api.get<WorkflowVersionDto>(`/workflows/${id}/versions/${versionId}`, undefined, { signal }),
    staleTime: Infinity, // published versions are immutable (ADR-005)
  });
}

export function useCreateWorkflow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateWorkflowRequest) => api.post<WorkflowDetailDto>('/workflows', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['workflows', 'list'] }),
  });
}

export function useUpdateWorkflow(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateWorkflowRequest) => api.patch<WorkflowDetailDto>(`/workflows/${id}`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['workflows'] }),
  });
}

export function useArchiveWorkflow(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<WorkflowDetailDto>(`/workflows/${id}/archive`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['workflows'] }),
  });
}

export function useDuplicateWorkflow(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.post<WorkflowDetailDto>(`/workflows/${id}/duplicate`, { name }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['workflows', 'list'] }),
  });
}

/**
 * Saves the draft with optimistic concurrency: the body names the draft id and revision the builder last
 * received from the server (both null for a first draft). A stale body fails with 409
 * DRAFT_REVISION_CONFLICT; mutations are never retried automatically.
 */
export function useSaveDraft(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SaveDraftRequest) => api.put<WorkflowVersionDto>(`/workflows/${id}/draft`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.workflow(id) }),
  });
}

/**
 * Loads the latest server state of a workflow on demand (draft conflict recovery). Fetches directly and
 * only writes the cache on success, so a failed reload never replaces the page (and the builder's
 * unsaved content) with an error state.
 */
export function useReloadWorkflow(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.get<WorkflowDetailDto>(`/workflows/${id}`),
    onSuccess: (detail) => qc.setQueryData(keys.workflow(id), detail),
  });
}

/** Discards only the named draft revision; a newer revision saved by someone else is a 409. */
export function useDiscardDraft(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (expected: DiscardDraftQuery) => api.delete<void>(`/workflows/${id}/draft`, { query: { ...expected } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.workflow(id) }),
  });
}

export function useValidateDraft(id: string) {
  return useMutation({
    mutationFn: (definition: WorkflowDefinition) => api.post<DefinitionValidationDto>(`/workflows/${id}/draft/validate`, { definition }),
  });
}

export function usePublishDraft(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: PublishVersionRequest) => api.post<WorkflowVersionDto>(`/workflows/${id}/versions`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['workflows'] }),
  });
}

// ---------- Executions ----------
export interface ExecutionListParams extends Params {
  page: number;
  pageSize: number;
  status?: ExecutionStatus;
  workflowId?: string;
  projectId?: string;
  sort?: 'createdAt' | 'completedAt';
  order?: 'asc' | 'desc';
}

export function useExecutions(params: ExecutionListParams) {
  return useQuery({
    queryKey: keys.executions(params),
    queryFn: ({ signal }) => api.get<Page<ExecutionSummaryDto>>('/executions', params, { signal }),
    placeholderData: keepPreviousData,
  });
}

/** Polls every 3 s while the execution is non-terminal; stops once it is terminal. */
export function useExecution(id: string) {
  return useQuery({
    queryKey: keys.execution(id),
    queryFn: ({ signal }) => api.get<ExecutionDetailDto>(`/executions/${id}`, undefined, { signal }),
    refetchInterval: (query) => {
      const data = query.state.data;
      if (data && isTerminalExecutionStatus(data.status)) return false;
      return POLL.execution;
    },
    refetchIntervalInBackground: false,
  });
}

/**
 * Starts a new execution of a published version. One idempotency key per user intent:
 * callers create the key when the intent begins (dialog open) and reuse it on retry.
 */
export function useStartExecution() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ workflowId, workflowVersionId, idempotencyKey }: { workflowId: string; workflowVersionId: string; idempotencyKey?: string }) =>
      api.post<StartExecutionResponse>(`/workflows/${workflowId}/executions`, { workflowVersionId }, { idempotencyKey: idempotencyKey ?? newIdempotencyKey() }),
    // Refresh lists on failure too: a 503 TEMPORAL_UNAVAILABLE still records a FAILED execution.
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['executions', 'list'] });
      void qc.invalidateQueries({ queryKey: keys.dashboard });
    },
  });
}

export function useCancelExecution(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<ExecutionDetailDto>(`/executions/${id}/cancel`),
    onSuccess: (data) => {
      if (data) qc.setQueryData(keys.execution(id), data);
      return qc.invalidateQueries({ queryKey: ['executions'] });
    },
    onError: () => qc.invalidateQueries({ queryKey: keys.execution(id) }),
  });
}

// ---------- Approvals ----------
export interface ApprovalListParams extends Params {
  page: number;
  pageSize: number;
  status?: ApprovalStatus;
  executionId?: string;
}

export function useApprovals(params: ApprovalListParams, enabled = true) {
  return useQuery({
    queryKey: keys.approvals(params),
    queryFn: ({ signal }) => api.get<Page<ApprovalDto>>('/approvals', params, { signal }),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function usePendingApprovalCount(enabled: boolean) {
  return useQuery({
    queryKey: keys.pendingApprovals,
    queryFn: async ({ signal }) => (await api.get<Page<ApprovalDto>>('/approvals', { status: 'PENDING', page: 1, pageSize: 1 }, { signal })).total,
    refetchInterval: POLL.approvalsBadge,
    enabled,
  });
}

export function useApproval(id: string) {
  return useQuery({ queryKey: keys.approval(id), queryFn: ({ signal }) => api.get<ApprovalDto>(`/approvals/${id}`, undefined, { signal }) });
}

function invalidateApprovalState(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: ['approvals'] });
  void qc.invalidateQueries({ queryKey: ['executions'] });
  void qc.invalidateQueries({ queryKey: keys.dashboard });
}

export function useDecideApproval(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (decision: { kind: 'approve'; comment?: string } | { kind: 'reject'; reason: string }) =>
      decision.kind === 'approve'
        ? api.post<ApprovalDto>(`/approvals/${id}/approve`, decision.comment ? { comment: decision.comment } : {})
        : api.post<ApprovalDto>(`/approvals/${id}/reject`, { reason: decision.reason }),
    onSuccess: (data) => {
      if (data) qc.setQueryData(keys.approval(id), data);
      invalidateApprovalState(qc);
    },
    // A 409 (already decided, expired, no longer waiting) means our copy is stale: refresh it.
    onError: () => invalidateApprovalState(qc),
  });
}

// ---------- Audit ----------
export interface AuditListParams extends Params {
  page: number;
  pageSize: number;
  actorId?: string;
  action?: string;
  targetType?: string;
  targetId?: string;
  severity?: 'info' | 'warning' | 'security';
  from?: string;
  to?: string;
}

export function useAuditEvents(params: AuditListParams) {
  return useQuery({
    queryKey: keys.audit(params),
    queryFn: ({ signal }) => api.get<Page<AuditEventDto>>('/audit-events', params, { signal }),
    placeholderData: keepPreviousData,
  });
}

// ---------- Notifications ----------
export function useUnreadCount() {
  return useQuery({
    queryKey: keys.unreadCount,
    queryFn: async ({ signal }) => {
      const res = await api.get<{ count: number } | number>('/notifications/unread-count', undefined, { signal });
      return typeof res === 'number' ? res : (res?.count ?? 0);
    },
    refetchInterval: POLL.notifications,
  });
}

export function useNotifications(params: { page: number; pageSize: number; unread?: 'true' | 'false' }, enabled = true) {
  return useQuery({
    queryKey: keys.notifications(params),
    queryFn: ({ signal }) => api.get<Page<NotificationDto>>('/notifications', params, { signal }),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useMarkNotificationRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<NotificationDto>(`/notifications/${id}/read`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['notifications'] }),
  });
}

export function useMarkAllNotificationsRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ updated: number }>('/notifications/read-all'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['notifications'] }),
  });
}

// ---------- Dashboard / System ----------
export function useDashboard() {
  return useQuery({ queryKey: keys.dashboard, queryFn: ({ signal }) => api.get<DashboardSummaryDto>('/dashboard/summary', undefined, { signal }) });
}

export function useSystemHealth() {
  return useQuery({
    queryKey: keys.health,
    queryFn: ({ signal }) => api.get<SystemHealthDto>('/system/health', undefined, { signal }),
    refetchInterval: POLL.health,
  });
}

export function useSystemInfo() {
  return useQuery({ queryKey: keys.info, queryFn: ({ signal }) => api.get<SystemInfoDto>('/system/info', undefined, { signal }) });
}

// ---------- Profile ----------
export function useUpdateProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (displayName: string) => api.patch<MeDto>('/auth/me', { displayName }),
    onSuccess: (me) => qc.setQueryData(keys.me, me),
  });
}

export function useChangePassword() {
  return useMutation({
    mutationFn: (body: { currentPassword: string; newPassword: string }) => api.post<void>('/auth/password', body),
  });
}

// ---------- Members ----------
export interface MemberListParams extends Params {
  page: number;
  pageSize: number;
  q?: string;
  role?: Role;
  active?: 'true' | 'false';
}

export function useMembers(params: MemberListParams, enabled = true) {
  return useQuery({
    queryKey: keys.members(params),
    queryFn: ({ signal }) => api.get<Page<UserDto>>('/members', params, { signal }),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useCreateMember() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateMemberRequest) => api.post<UserDto>('/members', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['members'] }),
  });
}

export function useUpdateMember() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateMemberRequest }) => api.patch<UserDto>(`/members/${id}`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['members'] }),
  });
}

export function useSetMemberActive() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) => api.post<UserDto>(`/members/${id}/${active ? 'reactivate' : 'deactivate'}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['members'] }),
  });
}

// ---------- Invitations (ADR-026) ----------
export interface InvitationListParams extends Params {
  page: number;
  pageSize: number;
  status?: InvitationStatus;
}

export function useInvitations(params: InvitationListParams, enabled = true) {
  return useQuery({
    queryKey: keys.invitations(params),
    queryFn: ({ signal }) => api.get<Page<InvitationDto>>('/members/invitations', params, { signal }),
    placeholderData: keepPreviousData,
    enabled,
  });
}

/**
 * Creates an invitation and returns the one-time token to the caller only. Deliberately not a `useMutation`: the
 * mutation cache would keep the response (and its raw token) after the panel closes. The token must exist only in
 * the invite panel's component state (ADR-026 §13).
 */
export function useCreateInvitation() {
  const qc = useQueryClient();
  return useCallback(
    async (body: CreateInvitationRequest): Promise<CreateInvitationResponse> => {
      const result = await api.post<CreateInvitationResponse>('/members/invitations', body);
      void qc.invalidateQueries({ queryKey: ['invitations'] });
      return result;
    },
    [qc],
  );
}

export function useRevokeInvitation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<InvitationDto>(`/members/invitations/${id}/revoke`),
    // Refresh on failure too: INVITATION_NOT_PENDING means the list is showing an outdated status.
    onSettled: () => qc.invalidateQueries({ queryKey: ['invitations'] }),
  });
}
