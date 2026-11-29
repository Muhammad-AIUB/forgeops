import type { Permission, Role } from '@forgeops/contracts';

/** The authenticated principal attached to each request by the SessionGuard. */
export interface AuthUser {
  id: string;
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
}
