import type { ReactNode } from 'react';
import { Lock } from 'lucide-react';
import type { Permission } from '@forgeops/contracts';
import { useAuth } from './AuthProvider';
import { EmptyState } from '../components/ui/States';
import { ButtonLink } from '../components/ui/Button';

/** Hides a page the user's role cannot use. Cosmetic: the API enforces permissions itself. */
export function RequirePermission({ permission, children }: { permission: Permission; children: ReactNode }) {
  const { can } = useAuth();
  if (!can(permission)) {
    return (
      <div className="rounded-md border border-border bg-surface">
        <EmptyState
          icon={<Lock size={22} />}
          title="You do not have access to this page"
          description="Your role does not include the permission this page needs. Ask a workspace Owner if you need access."
          action={<ButtonLink to="/">Go to overview</ButtonLink>}
        />
      </div>
    );
  }
  return <>{children}</>;
}

/** Renders children only when the user has the permission. */
export function Can({ permission, children, fallback = null }: { permission: Permission; children: ReactNode; fallback?: ReactNode }) {
  const { can } = useAuth();
  return <>{can(permission) ? children : fallback}</>;
}
