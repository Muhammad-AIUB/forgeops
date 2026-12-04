/**
 * Roles and permissions (SECURITY_DESIGN.md §3, ADR-009, ADR-022, IMPLEMENTATION_PLAN.md §3).
 * The server enforces these on every route; the frontend uses them only to shape the UI.
 */
export const ROLES = ['OWNER', 'OPERATOR'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'workflow:read',
  'workflow:create',
  'workflow:edit',
  'execution:start',
  'execution:read',
  'execution:cancel',
  'execution:approve',
  /** Orchestration reconciliation (ADR-023): end an execution whose workflow is gone. Owners only. */
  'execution:reconcile',
  'audit:read',
  'project:read',
  'project:manage',
  'member:manage',
  'settings:manage',
  'activity:read',
  'system:read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const OPERATOR_PERMISSIONS: readonly Permission[] = [
  'workflow:read',
  'execution:start',
  'execution:read',
  'project:read',
  'activity:read',
  'system:read',
];

export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  OWNER: PERMISSIONS,
  OPERATOR: OPERATOR_PERMISSIONS,
};

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export function permissionsFor(role: Role): Permission[] {
  return [...ROLE_PERMISSIONS[role]];
}
