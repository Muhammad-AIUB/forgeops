import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import {
  EMAIL_TAKEN,
  permissionsFor,
  type ChangePasswordRequest,
  type LoginRequest,
  type MeDto,
  type SignupRequest,
  type UserDto,
  type WorkspaceDto,
} from '@forgeops/contracts';
import { DRIZZLE, type Database, type DbOrTx } from '../../common/database/database.module';
import type { AuthUser, RequestContext } from '../../common/auth/auth-user';
import { AppError } from '../../common/errors/app-error';
import { AuditService } from '../audit/audit.service';
import { users, workspaces, type UserRow } from './identity.schema';
import { MembersService } from './members.service';
import { PasswordService } from './password.service';
import { SessionsService } from './sessions.service';

const SIGNUP_EMAIL_TAKEN_MESSAGE = 'An account with this email already exists. Sign in instead, or use your invitation link.';

/** Default name of a workspace created by sign-up when the user gives none; always within the 100-character limit. */
export function defaultWorkspaceName(displayName: string): string {
  const suffix = "'s workspace";
  return `${displayName.slice(0, 100 - suffix.length)}${suffix}`;
}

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
    private readonly members: MembersService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Self-service sign-up (ADR-027). Creates a new workspace, its first Owner (the new user) and a session, all in one
   * transaction: a failure anywhere (including a concurrent sign-up or invitation for the same email losing on the
   * unique email index) rolls everything back, so a retry can never leave a second or orphaned workspace. It never
   * adds anyone to an existing workspace; that only happens through an invitation (ADR-026).
   *
   * A taken email gets 409 EMAIL_TAKEN. Without an email provider there is no out-of-band channel to hide that, the
   * same trade-off ADR-026 owner decision 8 accepted for invitations; rate limits bound enumeration.
   */
  async signup(input: SignupRequest, userAgent: string | undefined, requestId: string | null): Promise<{ token: string; me: MeDto }> {
    const email = input.email;
    // Cheap pre-check so a taken email does not cost an Argon2id hash; insertMember checks again in the transaction.
    const [existing] = await this.db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    if (existing) return this.rejectSignup(email, requestId);

    const passwordHash = await this.passwords.hash(input.password);
    const workspaceName = input.workspaceName ?? defaultWorkspaceName(input.displayName);
    try {
      return await this.db.transaction(async (tx) => {
        const [workspace] = await tx.insert(workspaces).values({ name: workspaceName }).returning();
        const ctx: RequestContext = { actor: null, requestId, workspaceId: workspace!.id };
        const user = await this.members.insertMember(
          tx,
          { workspaceId: workspace!.id, email, displayName: input.displayName, role: 'OWNER', passwordHash },
          ctx,
          'signup',
        );
        const actor = { id: user.id, name: user.displayName };
        await this.audit.record(
          {
            workspaceId: workspace!.id,
            actor,
            action: 'workspace.created',
            targetType: 'workspace',
            targetId: workspace!.id,
            severity: 'security',
            requestId,
            metadata: { name: workspace!.name, via: 'signup' },
          },
          tx,
        );
        const session = await this.sessions.create(user.id, userAgent, tx);
        const [row] = await tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id)).returning();
        await this.audit.record(
          { workspaceId: workspace!.id, actor, action: 'auth.login', targetType: 'user', targetId: user.id, requestId, metadata: { via: 'signup' } },
          tx,
        );
        return {
          token: session.token,
          me: {
            ...toUserDto(row!),
            permissions: permissionsFor(row!.role),
            sessionExpiresAt: session.expiresAt.toISOString(),
            workspace: { id: workspace!.id, name: workspace!.name },
          },
        };
      });
    } catch (err) {
      // Lost a race with another sign-up or an invitation acceptance for the same email: nothing was committed.
      if (err instanceof AppError && err.code === EMAIL_TAKEN) return this.rejectSignup(email, requestId);
      throw err;
    }
  }

  private async rejectSignup(email: string, requestId: string | null): Promise<never> {
    await this.audit.record({
      workspaceId: null,
      actor: null,
      action: 'auth.signup',
      targetType: 'user',
      outcome: 'denied',
      severity: 'security',
      requestId,
      metadata: { email, reason: 'email_taken' },
    });
    throw AppError.conflict(EMAIL_TAKEN, SIGNUP_EMAIL_TAKEN_MESSAGE);
  }

  /** Generic failure for unknown user, inactive user and wrong password alike. */
  async login(input: LoginRequest, userAgent: string | undefined, requestId: string | null): Promise<{ token: string; me: MeDto }> {
    const email = input.email.toLowerCase();
    const [user] = await this.db.select().from(users).where(eq(users.email, email)).limit(1);

    if (!user || !user.active) {
      await this.passwords.verifyAgainstDummy(input.password);
      await this.audit.record({
        workspaceId: user?.workspaceId ?? null,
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
        workspaceId: user.workspaceId,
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
        { workspaceId: user.workspaceId, actor: { id: user.id, name: user.displayName }, action: 'auth.login', targetType: 'user', targetId: user.id, requestId },
        tx,
      );
      return { session, row: row! };
    });

    return {
      token: session.token,
      me: {
        ...toUserDto(row),
        permissions: permissionsFor(row.role),
        sessionExpiresAt: session.expiresAt.toISOString(),
        workspace: await this.getWorkspace(this.db, row.workspaceId),
      },
    };
  }

  async logout(user: AuthUser, ctx: RequestContext): Promise<void> {
    await this.sessions.revoke(user.sessionId, 'logout');
    await this.audit.record({ workspaceId: user.workspaceId, actor: ctx.actor, action: 'auth.logout', targetType: 'user', targetId: user.id, requestId: ctx.requestId });
  }

  async me(user: AuthUser): Promise<MeDto> {
    const row = await this.getUserRow(user.id);
    return {
      ...toUserDto(row),
      permissions: [...user.permissions],
      sessionExpiresAt: user.sessionExpiresAt.toISOString(),
      workspace: await this.getWorkspace(this.db, row.workspaceId),
    };
  }

  async updateProfile(user: AuthUser, displayName: string, ctx: RequestContext): Promise<MeDto> {
    await this.db.transaction(async (tx) => {
      await tx.update(users).set({ displayName, updatedAt: new Date() }).where(eq(users.id, user.id));
      await this.audit.record(
        { workspaceId: user.workspaceId, actor: ctx.actor, action: 'user.profile_updated', targetType: 'user', targetId: user.id, requestId: ctx.requestId, metadata: { displayName } },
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
        workspaceId: user.workspaceId,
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
        { workspaceId: user.workspaceId, actor: ctx.actor, action: 'user.password_changed', targetType: 'user', targetId: user.id, severity: 'security', requestId: ctx.requestId },
        tx,
      );
    });
  }

  private async getWorkspace(db: DbOrTx, id: string): Promise<WorkspaceDto> {
    const [row] = await db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(eq(workspaces.id, id)).limit(1);
    if (!row) throw AppError.unauthorized();
    return row;
  }

  private async getUserRow(id: string): Promise<UserRow> {
    const [row] = await this.db.select().from(users).where(eq(users.id, id)).limit(1);
    if (!row) throw AppError.unauthorized();
    return row;
  }
}
