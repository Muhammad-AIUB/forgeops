import type { ReactNode } from 'react';
import { Outlet, createBrowserRouter, type RouteObject } from 'react-router';
import type { Permission } from '@forgeops/contracts';
import { AuthProvider, RequireAuth } from '../auth/AuthProvider';
import { RequirePermission } from '../auth/RequirePermission';
import { AppLayout } from '../components/layout/AppLayout';
import { LoginPage } from '../pages/auth/LoginPage';
import { SignupPage } from '../pages/auth/SignupPage';
import { AcceptInvitationPage } from '../pages/auth/AcceptInvitationPage';
import { DashboardPage } from '../pages/dashboard/DashboardPage';
import { ProjectsListPage } from '../pages/projects/ProjectsListPage';
import { ProjectDetailPage } from '../pages/projects/ProjectDetailPage';
import { ProjectCreatePage, ProjectEditPage } from '../pages/projects/ProjectFormPage';
import { WorkflowsListPage } from '../pages/workflows/WorkflowsListPage';
import { WorkflowDetailPage } from '../pages/workflows/WorkflowDetailPage';
import { WorkflowVersionPage } from '../pages/workflows/WorkflowVersionPage';
import { WorkflowBuilderPage } from '../pages/workflows/builder/WorkflowBuilderPage';
import { ExecutionsListPage } from '../pages/executions/ExecutionsListPage';
import { ExecutionDetailPage } from '../pages/executions/ExecutionDetailPage';
import { ApprovalsListPage } from '../pages/approvals/ApprovalsListPage';
import { ApprovalDetailPage } from '../pages/approvals/ApprovalDetailPage';
import { ActivitiesPage, ActivityDetailPage } from '../pages/activities/ActivitiesPages';
import { AuditPage } from '../pages/audit/AuditPage';
import { NotificationsPage } from '../pages/notifications/NotificationsPage';
import { TeamPage } from '../pages/team/TeamPage';
import { SettingsPage } from '../pages/settings/SettingsPage';
import { NotFoundPage } from '../pages/NotFoundPage';

function guard(permission: Permission, element: ReactNode) {
  return <RequirePermission permission={permission}>{element}</RequirePermission>;
}

/** Route table shared by the browser router and the tests' memory router. */
export const routes: RouteObject[] = [
  // Public invitation acceptance (ADR-026 §10). Outside AuthProvider: it needs no session, makes no /auth/me request
  // and never changes an existing session.
  { path: '/invite', element: <AcceptInvitationPage /> },
  {
    element: (
      <AuthProvider>
        <Outlet />
      </AuthProvider>
    ),
    children: [
      { path: '/login', element: <LoginPage /> },
      // Self-service sign-up (ADR-027): always creates a new, separate workspace. Joining a team is by invitation.
      { path: '/signup', element: <SignupPage /> },
      {
        element: (
          <RequireAuth>
            <AppLayout />
          </RequireAuth>
        ),
        children: [
          { index: true, element: <DashboardPage /> },
          { path: 'projects', element: guard('project:read', <ProjectsListPage />) },
          { path: 'projects/new', element: guard('project:manage', <ProjectCreatePage />) },
          { path: 'projects/:projectId', element: guard('project:read', <ProjectDetailPage />) },
          { path: 'projects/:projectId/edit', element: guard('project:manage', <ProjectEditPage />) },
          { path: 'workflows', element: guard('workflow:read', <WorkflowsListPage />) },
          { path: 'workflows/:workflowId', element: guard('workflow:read', <WorkflowDetailPage />) },
          { path: 'workflows/:workflowId/builder', element: guard('workflow:edit', <WorkflowBuilderPage />) },
          { path: 'workflows/:workflowId/versions/:versionId', element: guard('workflow:read', <WorkflowVersionPage />) },
          { path: 'executions', element: guard('execution:read', <ExecutionsListPage />) },
          { path: 'executions/:executionId', element: guard('execution:read', <ExecutionDetailPage />) },
          { path: 'approvals', element: guard('execution:read', <ApprovalsListPage />) },
          { path: 'approvals/:approvalId', element: guard('execution:read', <ApprovalDetailPage />) },
          { path: 'activities', element: guard('activity:read', <ActivitiesPage />) },
          { path: 'activities/:activityType', element: guard('activity:read', <ActivityDetailPage />) },
          { path: 'audit', element: guard('audit:read', <AuditPage />) },
          { path: 'notifications', element: <NotificationsPage /> },
          { path: 'team', element: guard('member:manage', <TeamPage />) },
          { path: 'settings', element: <SettingsPage /> },
          { path: '*', element: <NotFoundPage /> },
        ],
      },
    ],
  },
];

export function createAppRouter() {
  return createBrowserRouter(routes);
}
