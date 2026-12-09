import { AppError } from '../errors/app-error';
import type { Permission, Role } from '@forgeops/contracts';

/** The authenticated principal attached to each request by the SessionGuard. */
export interface AuthUser {
  id: string;
  /** The one workspace this user belongs to (ADR-027). Every workspace-scoped read and write is filtered by it. */
  workspaceId: string;
  email: string;
  displayName: string;
  role: Role;
  permissions: readonly Permission[];
  sessionId: string;
  sessionExpiresAt: Date;
}

/** Minimal actor reference passed to other modules (audit, notifications). */
export interface ActorRef {
  id: string;
  name: string;
}

export function actorOf(user: Pick<AuthUser, 'id' | 'displayName'>): ActorRef {
  return { id: user.id, name: user.displayName };
}

/** Per-request context passed into module services for auditing/correlation. */
export interface RequestContext {
  actor: ActorRef | null;
  requestId: string | null;
  /** The caller's workspace (ADR-027); null only for unauthenticated requests. */
  workspaceId: string | null;
}

/** The workspace of an authenticated request context; a missing workspace is treated as no session. */
export function workspaceOf(ctx: RequestContext): string {
  if (!ctx.workspaceId) throw AppError.unauthorized();
  return ctx.workspaceId;
}
