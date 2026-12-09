import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, eq, ilike, or, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import { EMAIL_TAKEN, emailSchema, type CreateMemberRequest, type listMembersQuerySchema, type Page, type Role, type UpdateMemberRequest, type UserDto } from '@forgeops/contracts';
import { DRIZZLE, type Database, type Tx } from '../../common/database/database.module';
import { workspaceOf, type AuthUser, type RequestContext } from '../../common/auth/auth-user';
import { AppError } from '../../common/errors/app-error';
import { offsetOf, toPage } from '../../common/http/pagination';
import { AuditService } from '../audit/audit.service';
import { toUserDto } from './auth.service';
import { users, type UserRow } from './identity.schema';
import { PasswordService } from './password.service';
import { SessionsService } from './sessions.service';

export type ListMembersQuery = z.output<typeof listMembersQuerySchema>;

/**
 * How a member was created; recorded as `via` in the `member.created` audit metadata (ADR-026 §7, ADR-027):
 * `direct` by an Owner, `invitation` by accepting one, `signup` as the first Owner of a new workspace.
 */
export type MemberCreatedVia = 'direct' | 'invitation' | 'signup';

/** Input of MembersService.insertMember. The password is already hashed (Argon2id), outside the transaction. */
export interface NewMember {
  /** The workspace the user joins; it must already exist in the caller's transaction (ADR-027). */
  workspaceId: string;
  email: string;
  displayName: string;
  role: Role;
  passwordHash: string;
}

/** Escapes LIKE wildcards so a search term is matched literally. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Postgres unique_violation, whether or not the driver error is wrapped by Drizzle. */
function isUniqueViolation(err: unknown): boolean {
  const code = (e: unknown): unknown => (e !== null && typeof e === 'object' ? (e as { code?: unknown }).code : undefined);
  const cause = err !== null && typeof err === 'object' ? (err as { cause?: unknown }).cause : undefined;
  return code(err) === '23505' || code(cause) === '23505';
}

/**
 * Team and role management (Feature 02, ADR-009). Owner-only; the controller enforces `member:manage`.
 * Every operation is limited to the caller's workspace (ADR-027): a member of another workspace is "not found".
 * Invariants: at least one active Owner always remains in each workspace; an Owner cannot deactivate themself.
 * Role changes take effect on the next request because SessionsService re-reads the role every time.
 */
@Injectable()
export class MembersService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionsService,
    private readonly audit: AuditService,
  ) {}

  async list(workspaceId: string, query: ListMembersQuery): Promise<Page<UserDto>> {
    const conditions: SQL[] = [eq(users.workspaceId, workspaceId)];
    if (query.q) {
      const pattern = likePattern(query.q);
      conditions.push(or(ilike(users.email, pattern), ilike(users.displayName, pattern))!);
    }
    if (query.role) conditions.push(eq(users.role, query.role));
    if (query.active) conditions.push(eq(users.active, query.active === 'true'));
    const where = and(...conditions);

    const [rows, totals] = await Promise.all([
      this.db
        .select()
        .from(users)
        .where(where)
        .orderBy(asc(users.displayName), asc(users.id))
        .limit(query.pageSize)
        .offset(offsetOf(query.page, query.pageSize)),
      this.db.select({ total: count() }).from(users).where(where),
    ]);
    return toPage(rows.map(toUserDto), totals[0]?.total ?? 0, query.page, query.pageSize);
  }

  async create(input: CreateMemberRequest, ctx: RequestContext): Promise<UserDto> {
    const email = emailSchema.parse(input.email);
    // Cheap pre-check so a taken email does not cost an Argon2id hash; insertMember checks again in the transaction.
    const [existing] = await this.db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    if (existing) throw this.emailTaken();

    const passwordHash = await this.passwords.hash(input.initialPassword);
    const workspaceId = workspaceOf(ctx);
    const row = await this.db.transaction((tx) =>
      this.insertMember(tx, { workspaceId, email, displayName: input.displayName, role: input.role, passwordHash }, ctx, 'direct'),
    );
    return toUserDto(row);
  }

  /**
   * The one place that creates a user row through the API, shared by direct creation (`create`) and invitation
   * acceptance (ADR-026 §7), so normalisation, the uniqueness check, unique-violation handling and the
   * `member.created` audit event are identical for both paths. Runs inside the caller's transaction and never
   * commits: any error (including EMAIL_TAKEN) rolls the caller's whole transaction back.
   *
   * Actor of `member.created`: `ctx.actor` for `direct` (the Owner); the new user themself for `invitation`
   * (ADR-026 §9) and `signup` (ADR-027), since they have no session yet. `via` is recorded in the audit metadata.
   * Email uniqueness is global: one account per email across all workspaces, because sign-in is by email alone.
   */
  async insertMember(tx: Tx, input: NewMember, ctx: RequestContext, via: MemberCreatedVia): Promise<UserRow> {
    const email = emailSchema.parse(input.email);
    const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    if (existing) throw this.emailTaken();

    let created: UserRow;
    try {
      [created] = (await tx
        .insert(users)
        .values({ workspaceId: input.workspaceId, email, displayName: input.displayName, passwordHash: input.passwordHash, role: input.role })
        .returning()) as [UserRow];
    } catch (err) {
      // A concurrent creation of the same email that the check above could not see yet loses on the unique index.
      // The statement error has already aborted the transaction; rethrowing makes the caller roll it back.
      if (isUniqueViolation(err)) throw this.emailTaken();
      throw err;
    }
    await this.audit.record(
      {
        workspaceId: input.workspaceId,
        actor: via === 'direct' ? ctx.actor : { id: created.id, name: created.displayName },
        action: 'member.created',
        targetType: 'user',
        targetId: created.id,
        severity: 'security',
        requestId: ctx.requestId,
        metadata: { email, displayName: created.displayName, role: input.role, via },
      },
      tx,
    );
    return created;
  }

  async update(id: string, input: UpdateMemberRequest, ctx: RequestContext): Promise<UserDto> {
    const workspaceId = workspaceOf(ctx);
    const row = await this.db.transaction(async (tx) => {
      const activeOwners = await this.lockActiveOwners(tx, workspaceId);
      const target = await this.lockUser(tx, workspaceId, id);

      const roleChanged = input.role !== undefined && input.role !== target.role;
      const nameChanged = input.displayName !== undefined && input.displayName !== target.displayName;
      if (!roleChanged && !nameChanged) return target;

      if (roleChanged && target.role === 'OWNER' && target.active && activeOwners.length <= 1) {
        throw this.lastOwner();
      }

      const patch: Partial<Pick<UserRow, 'role' | 'displayName'>> & { updatedAt: Date } = { updatedAt: new Date() };
      if (roleChanged) patch.role = input.role as Role;
      if (nameChanged) patch.displayName = input.displayName!;
      const [updated] = await tx.update(users).set(patch).where(eq(users.id, id)).returning();

      if (nameChanged) {
        await this.audit.record(
          {
            workspaceId,
            actor: ctx.actor,
            action: 'member.updated',
            targetType: 'user',
            targetId: id,
            requestId: ctx.requestId,
            metadata: { from: { displayName: target.displayName }, to: { displayName: input.displayName } },
          },
          tx,
        );
      }
      if (roleChanged) {
        await this.audit.record(
          {
            workspaceId,
            actor: ctx.actor,
            action: 'member.role_changed',
            targetType: 'user',
            targetId: id,
            severity: 'security',
            requestId: ctx.requestId,
            metadata: { from: target.role, to: input.role },
          },
          tx,
        );
      }
      return updated!;
    });
    return toUserDto(row);
  }

  async deactivate(id: string, actor: AuthUser, ctx: RequestContext): Promise<UserDto> {
    if (id === actor.id) {
      throw AppError.conflict('CANNOT_DEACTIVATE_SELF', 'You cannot deactivate your own account.');
    }
    const workspaceId = workspaceOf(ctx);
    const row = await this.db.transaction(async (tx) => {
      const activeOwners = await this.lockActiveOwners(tx, workspaceId);
      const target = await this.lockUser(tx, workspaceId, id);
      if (!target.active) return target;
      if (target.role === 'OWNER' && activeOwners.length <= 1) throw this.lastOwner();

      const [updated] = await tx.update(users).set({ active: false, updatedAt: new Date() }).where(eq(users.id, id)).returning();
      await this.sessions.revokeAllForUser(id, 'user_deactivated', undefined, tx);
      await this.audit.record(
        {
          workspaceId,
          actor: ctx.actor,
          action: 'member.deactivated',
          targetType: 'user',
          targetId: id,
          severity: 'security',
          requestId: ctx.requestId,
          metadata: { email: target.email, role: target.role },
        },
        tx,
      );
      return updated!;
    });
    return toUserDto(row);
  }

  async reactivate(id: string, ctx: RequestContext): Promise<UserDto> {
    const workspaceId = workspaceOf(ctx);
    const row = await this.db.transaction(async (tx) => {
      const target = await this.lockUser(tx, workspaceId, id);
      if (target.active) return target;
      const [updated] = await tx.update(users).set({ active: true, updatedAt: new Date() }).where(eq(users.id, id)).returning();
      await this.audit.record(
        {
          workspaceId,
          actor: ctx.actor,
          action: 'member.reactivated',
          targetType: 'user',
          targetId: id,
          severity: 'security',
          requestId: ctx.requestId,
          metadata: { email: target.email, role: target.role },
        },
        tx,
      );
      return updated!;
    });
    return toUserDto(row);
  }

  /**
   * Locks every active Owner row of the workspace (in id order, so concurrent callers cannot deadlock). Two concurrent
   * demotions/deactivations serialise here; the second re-evaluates after the first commits and sees
   * only the remaining Owner, so the last Owner can never be removed.
   */
  private async lockActiveOwners(tx: Tx, workspaceId: string): Promise<string[]> {
    const rows = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.workspaceId, workspaceId), eq(users.role, 'OWNER'), eq(users.active, true)))
      .orderBy(asc(users.id))
      .for('update');
    return rows.map((r) => r.id);
  }

  /** A user of another workspace is reported exactly like a missing one (ADR-027). */
  private async lockUser(tx: Tx, workspaceId: string, id: string): Promise<UserRow> {
    const [row] = await tx
      .select()
      .from(users)
      .where(and(eq(users.id, id), eq(users.workspaceId, workspaceId)))
      .limit(1)
      .for('update');
    if (!row) throw AppError.notFound('Member');
    return row;
  }

  private emailTaken(): AppError {
    return AppError.conflict(EMAIL_TAKEN, 'A member with this email already exists.');
  }

  private lastOwner(): AppError {
    return AppError.conflict('LAST_OWNER', 'At least one active Owner must remain.');
  }
}
