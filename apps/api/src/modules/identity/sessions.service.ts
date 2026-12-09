import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { permissionsFor } from '@forgeops/contracts';
import { APP_CONFIG, type AppConfig } from '../../common/config/config';
import { DRIZZLE, type Database, type DbOrTx } from '../../common/database/database.module';
import type { AuthUser } from '../../common/auth/auth-user';
import { sessions, users } from './identity.schema';

/** Only re-write last_seen_at when it is older than this, to avoid a write on every request. */
const TOUCH_INTERVAL_MS = 60_000;

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Opaque, database-backed sessions (ADR-010): 256-bit random token, only its SHA-256 hash stored,
 * idle and absolute expiry enforced here on every request.
 */
@Injectable()
export class SessionsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  get idleMs(): number {
    return this.config.SESSION_IDLE_MINUTES * 60_000;
  }

  get absoluteMs(): number {
    return this.config.SESSION_ABSOLUTE_HOURS * 3_600_000;
  }

  async create(userId: string, userAgent: string | undefined, tx?: DbOrTx): Promise<{ token: string; sessionId: string; expiresAt: Date }> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + this.absoluteMs);
    const [row] = await (tx ?? this.db)
      .insert(sessions)
      .values({ userId, tokenHash: hashToken(token), expiresAt, userAgent: userAgent?.slice(0, 300) ?? null })
      .returning({ id: sessions.id });
    return { token, sessionId: row!.id, expiresAt };
  }

  /** Returns the principal for a valid session token, or null. Expired sessions are revoked as a side effect. */
  async validate(token: string): Promise<AuthUser | null> {
    if (!token || token.length > 200) return null;
    const rows = await this.db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(eq(sessions.tokenHash, hashToken(token)))
      .limit(1);
    const row = rows[0];
    if (!row || row.session.revokedAt) return null;

    const now = Date.now();
    if (row.session.expiresAt.getTime() <= now) {
      await this.revoke(row.session.id, 'absolute_expiry');
      return null;
    }
    if (row.session.lastSeenAt.getTime() + this.idleMs <= now) {
      await this.revoke(row.session.id, 'idle_expiry');
      return null;
    }
    if (!row.user.active) {
      await this.revoke(row.session.id, 'user_inactive');
      return null;
    }
    if (now - row.session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
      await this.db.update(sessions).set({ lastSeenAt: new Date(now) }).where(eq(sessions.id, row.session.id));
    }
    const idleExpiry = Math.max(now, row.session.lastSeenAt.getTime()) + this.idleMs;
    return {
      id: row.user.id,
      workspaceId: row.user.workspaceId,
      email: row.user.email,
      displayName: row.user.displayName,
      role: row.user.role,
      permissions: permissionsFor(row.user.role),
      sessionId: row.session.id,
      sessionExpiresAt: new Date(Math.min(row.session.expiresAt.getTime(), idleExpiry)),
    };
  }

  async revoke(sessionId: string, reason: string, tx?: DbOrTx): Promise<void> {
    await (tx ?? this.db)
      .update(sessions)
      .set({ revokedAt: new Date(), revokedReason: reason })
      .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)));
  }

  /** Revokes every active session of a user, optionally keeping one (e.g. the caller's own after a password change). */
  async revokeAllForUser(userId: string, reason: string, exceptSessionId?: string, tx?: DbOrTx): Promise<void> {
    const conditions = [eq(sessions.userId, userId), isNull(sessions.revokedAt)];
    if (exceptSessionId) conditions.push(ne(sessions.id, exceptSessionId));
    await (tx ?? this.db)
      .update(sessions)
      .set({ revokedAt: new Date(), revokedReason: reason })
      .where(and(...conditions));
  }
}
