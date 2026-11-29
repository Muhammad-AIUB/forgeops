import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { permissionsFor, type ChangePasswordRequest, type LoginRequest, type MeDto, type UserDto } from '@forgeops/contracts';
import { DRIZZLE, type Database } from '../../common/database/database.module';
import type { AuthUser, RequestContext } from '../../common/auth/auth-user';
import { AppError } from '../../common/errors/app-error';
import { AuditService } from '../audit/audit.service';
import { users, type UserRow } from './identity.schema';
import { PasswordService } from './password.service';
import { SessionsService } from './sessions.service';

export function toUserDto(row: UserRow): UserDto {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    role: row.role,
    active: row.active,
    createdAt: row.createdAt.toISOString(),
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
  };
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionsService,
    private readonly audit: AuditService,
  ) {}

  /** Generic failure for unknown user, inactive user and wrong password alike. */
  async login(input: LoginRequest, userAgent: string | undefined, requestId: string | null): Promise<{ token: string; me: MeDto }> {
    const email = input.email.toLowerCase();
    const [user] = await this.db.select().from(users).where(eq(users.email, email)).limit(1);

    if (!user || !user.active) {
      await this.passwords.verifyAgainstDummy(input.password);
      await this.audit.record({
        actor: null,
        action: 'auth.login',
        targetType: 'user',
        targetId: user?.id ?? null,
        outcome: 'denied',
        severity: 'security',
        requestId,
        metadata: { email, reason: user ? 'inactive' : 'unknown_user' },
      });
      throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    if (!(await this.passwords.verify(user.passwordHash, input.password))) {
      await this.audit.record({
        actor: null,
        action: 'auth.login',
        targetType: 'user',
        targetId: user.id,
        outcome: 'denied',
        severity: 'security',
        requestId,
        metadata: { email, reason: 'wrong_password' },
      });
      throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const { session, row } = await this.db.transaction(async (tx) => {
      const session = await this.sessions.create(user.id, userAgent, tx);
      const [row] = await tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id)).returning();
      await this.audit.record(
        { actor: { id: user.id, name: user.displayName }, action: 'auth.login', targetType: 'user', targetId: user.id, requestId },
        tx,
      );
      return { session, row: row! };
    });

    return {
      token: session.token,
      me: { ...toUserDto(row), permissions: permissionsFor(row.role), sessionExpiresAt: session.expiresAt.toISOString() },
    };
  }

  async logout(user: AuthUser, ctx: RequestContext): Promise<void> {
    await this.sessions.revoke(user.sessionId, 'logout');
    await this.audit.record({ actor: ctx.actor, action: 'auth.logout', targetType: 'user', targetId: user.id, requestId: ctx.requestId });
  }

  async me(user: AuthUser): Promise<MeDto> {
    const row = await this.getUserRow(user.id);
    return { ...toUserDto(row), permissions: [...user.permissions], sessionExpiresAt: user.sessionExpiresAt.toISOString() };
  }

  async updateProfile(user: AuthUser, displayName: string, ctx: RequestContext): Promise<MeDto> {
    await this.db.transaction(async (tx) => {
      await tx.update(users).set({ displayName, updatedAt: new Date() }).where(eq(users.id, user.id));
      await this.audit.record(
        { actor: ctx.actor, action: 'user.profile_updated', targetType: 'user', targetId: user.id, requestId: ctx.requestId, metadata: { displayName } },
        tx,
      );
    });
    return this.me({ ...user, displayName });
  }

  /** Verifies the current password, stores the new hash and revokes every other session (SECURITY_DESIGN.md §6). */
  async changePassword(user: AuthUser, input: ChangePasswordRequest, ctx: RequestContext): Promise<void> {
    const row = await this.getUserRow(user.id);
    if (!(await this.passwords.verify(row.passwordHash, input.currentPassword))) {
      await this.audit.record({
        actor: ctx.actor,
        action: 'user.password_changed',
        targetType: 'user',
        targetId: user.id,
        outcome: 'denied',
        severity: 'security',
        requestId: ctx.requestId,
        metadata: { reason: 'wrong_current_password' },
      });
      throw AppError.badRequest('INVALID_CURRENT_PASSWORD', 'The current password is incorrect.');
    }
    const passwordHash = await this.passwords.hash(input.newPassword);
    await this.db.transaction(async (tx) => {
      await tx.update(users).set({ passwordHash, passwordChangedAt: new Date(), updatedAt: new Date() }).where(eq(users.id, user.id));
      await this.sessions.revokeAllForUser(user.id, 'password_changed', user.sessionId, tx);
      await this.audit.record(
        { actor: ctx.actor, action: 'user.password_changed', targetType: 'user', targetId: user.id, severity: 'security', requestId: ctx.requestId },
        tx,
      );
    });
  }

  private async getUserRow(id: string): Promise<UserRow> {
    const [row] = await this.db.select().from(users).where(eq(users.id, id)).limit(1);
    if (!row) throw AppError.unauthorized();
    return row;
  }
}
