import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, count, desc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  EMAIL_TAKEN,
  INVITATION_LIMIT,
  INVITATION_NOT_PENDING,
  emailSchema,
  type CreateInvitationRequest,
  type CreateInvitationResponse,
  type InvitationBlockedReason,
  type InvitationDto,
  type InvitationStatus,
  type ListInvitationsQuery,
  type Page,
} from '@forgeops/contracts';
import { APP_CONFIG, type AppConfig } from '../../common/config/config';
import { DRIZZLE, type Database, type DbOrTx } from '../../common/database/database.module';
import type { AuthUser, RequestContext } from '../../common/auth/auth-user';
import { AppError } from '../../common/errors/app-error';
import { offsetOf, toPage } from '../../common/http/pagination';
import { AuditService } from '../audit/audit.service';
import { userInvitations as inv, users } from './identity.schema';
import { invitationIsPendingSql, invitationStatusSql } from './invitation-status';
import { hashToken } from './sessions.service';

/**
 * Key of the transaction-scoped advisory lock that serialises every invitation creation (ADR-026 §8.1). One fixed
 * 64-bit constant (the ASCII bytes of "FOINVITE"), defined only here and used by no other lock in the application.
 */
export const INVITATION_CREATE_LOCK_KEY = 5066348706619020357n;

const inviter = alias(users, 'inviter');

/** PENDING but a user with the email already exists, so it cannot be accepted (ADR-026 §6). Computed, never stored. */
const blockedReasonSql = sql<InvitationBlockedReason | null>`case
  when ${invitationStatusSql} = 'PENDING' and exists (select 1 from ${users} where ${users.email} = ${inv.email})
  then 'EMAIL_TAKEN'
  else null
end`;

/** The columns an InvitationDto is built from. Never the token hash (ADR-026 §6, §13). */
const dtoSelection = {
  id: inv.id,
  email: inv.email,
  displayName: inv.displayName,
  role: inv.role,
  status: invitationStatusSql,
  blockedReason: blockedReasonSql,
  invitedById: inviter.id,
  invitedByName: inviter.displayName,
  createdAt: inv.createdAt,
  expiresAt: inv.expiresAt,
  acceptedAt: inv.acceptedAt,
  revokedAt: inv.revokedAt,
};

interface DtoRow {
  id: string;
  email: string;
  displayName: string | null;
  role: 'OWNER' | 'OPERATOR';
  status: InvitationStatus;
  blockedReason: InvitationBlockedReason | null;
  invitedById: string;
  invitedByName: string;
  createdAt: Date;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
}

function toInvitationDto(row: DtoRow): InvitationDto {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    role: row.role,
    status: row.status,
    blockedReason: row.blockedReason,
    invitedBy: { id: row.invitedById, displayName: row.invitedByName },
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    acceptedAt: row.acceptedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

/**
 * Owner-side invitation management (ADR-026). `create` is the only code that inserts into `user_invitations`; every
 * creation path must go through it, so that the pending-cap locking protocol (§8.1) holds.
 */
@Injectable()
export class InvitationsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  /**
   * Creates an invitation following the locking protocol of ADR-026 §8.1, all in one transaction:
   * advisory lock → EMAIL_TAKEN check → supersede an open invitation for the email → count PENDING → cap check →
   * insert and audit → commit. A failure at any step rolls back everything, including the supersede.
   * The raw token is returned here once and is never stored, logged or audited; only its SHA-256 hash is stored.
   */
  async create(input: CreateInvitationRequest, actor: AuthUser, ctx: RequestContext): Promise<CreateInvitationResponse> {
    // Same normalisation rule as every other email path (ADR-026 §2.1); a no-op for controller input.
    const email = emailSchema.parse(input.email);
    const displayName = input.displayName ?? null;
    const role = input.role;
    const maxPending = this.config.INVITATION_MAX_PENDING;
    const ttlHours = this.config.INVITATION_TTL_HOURS;

    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);

    const workspaceId = actor.workspaceId;
    const invitation = await this.db.transaction(async (tx) => {
      // 1. The lock comes first, before any other read or lock in this transaction (lock order: advisory → rows).
      await tx.execute(sql`select pg_advisory_xact_lock(${sql.raw(INVITATION_CREATE_LOCK_KEY.toString())}::bigint)`);

      // 2. No user may have the email, active or not.
      const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
      if (existing) throw AppError.conflict(EMAIL_TAKEN, 'A member with this email already exists.');

      // 3. Supersede this workspace's open invitation for the email, if any (pending or expired; ADR-026 §2).
      // Another workspace's invitation for the same email is never touched (ADR-027).
      const superseded = await tx
        .update(inv)
        .set({ revokedAt: sql`now()`, revokedByUserId: actor.id, revokedReason: 'superseded' })
        .where(and(eq(inv.workspaceId, workspaceId), eq(inv.email, email), isNull(inv.acceptedAt), isNull(inv.revokedAt)))
        .returning({ id: inv.id, email: inv.email, role: inv.role });
      for (const old of superseded) {
        await this.audit.record(
          {
            workspaceId,
            actor: ctx.actor,
            action: 'member.invitation_revoked',
            targetType: 'invitation',
            targetId: old.id,
            severity: 'security',
            requestId: ctx.requestId,
            metadata: { email: old.email, role: old.role, reason: 'superseded', invitationId: old.id },
          },
          tx,
        );
      }

      // 4. Count this workspace's PENDING invitations with the database clock (the cap is per workspace, ADR-027, so
      // one workspace cannot use up another's). 5. Enforce the cap; throwing rolls back step 3.
      const [pending] = await tx.select({ n: count() }).from(inv).where(and(eq(inv.workspaceId, workspaceId), invitationIsPendingSql));
      if ((pending?.n ?? 0) >= maxPending) {
        throw AppError.conflict(INVITATION_LIMIT, `There are already ${maxPending} pending invitations. Revoke one before inviting again.`);
      }

      // 6. Insert and audit. created_at and expires_at both come from the database clock.
      const [created] = await tx
        .insert(inv)
        .values({
          workspaceId,
          email,
          displayName,
          role,
          tokenHash,
          invitedByUserId: actor.id,
          expiresAt: sql`now() + make_interval(hours => ${ttlHours}::int)`,
        })
        .returning({ id: inv.id, expiresAt: inv.expiresAt });
      await this.audit.record(
        {
          workspaceId,
          actor: ctx.actor,
          action: 'member.invitation_created',
          targetType: 'invitation',
          targetId: created!.id,
          severity: 'security',
          requestId: ctx.requestId,
          metadata: { email, role, expiresAt: created!.expiresAt.toISOString(), invitationId: created!.id },
        },
        tx,
      );
      return this.findDto(tx, created!.id);
    });

    return { invitation, token };
  }

  async list(workspaceId: string, query: ListInvitationsQuery): Promise<Page<InvitationDto>> {
    const conditions: SQL[] = [eq(inv.workspaceId, workspaceId)];
    if (query.status) conditions.push(sql`${invitationStatusSql} = ${query.status}`);
    const where = and(...conditions);
    const [rows, totals] = await Promise.all([
      this.db
        .select(dtoSelection)
        .from(inv)
        .innerJoin(inviter, eq(inviter.id, inv.invitedByUserId))
        .where(where)
        .orderBy(desc(inv.createdAt), desc(inv.id))
        .limit(query.pageSize)
        .offset(offsetOf(query.page, query.pageSize)),
      this.db.select({ total: count() }).from(inv).where(where),
    ]);
    return toPage((rows as DtoRow[]).map(toInvitationDto), totals[0]?.total ?? 0, query.page, query.pageSize);
  }

  /**
   * Revokes a PENDING invitation (ADR-026 §6). Already REVOKED → idempotent 200, nothing written. ACCEPTED or EXPIRED
   * → 409 INVITATION_NOT_PENDING: a terminal status never changes. The row lock serialises revoke against accept and
   * supersede; the status is evaluated on the locked row version.
   */
  async revoke(id: string, actor: AuthUser, ctx: RequestContext): Promise<InvitationDto> {
    const workspaceId = actor.workspaceId;
    return this.db.transaction(async (tx) => {
      // Another workspace's invitation is reported exactly like a missing one (ADR-027).
      const [row] = await tx
        .select({ id: inv.id, email: inv.email, role: inv.role, status: invitationStatusSql })
        .from(inv)
        .where(and(eq(inv.id, id), eq(inv.workspaceId, workspaceId)))
        .for('update');
      if (!row) throw AppError.notFound('Invitation');

      if (row.status === 'ACCEPTED' || row.status === 'EXPIRED') {
        throw AppError.conflict(INVITATION_NOT_PENDING, 'Only a pending invitation can be revoked.', { status: row.status });
      }
      if (row.status === 'PENDING') {
        const updated = await tx
          .update(inv)
          .set({ revokedAt: sql`now()`, revokedByUserId: actor.id, revokedReason: 'owner_revoked' })
          .where(and(eq(inv.id, id), isNull(inv.acceptedAt), isNull(inv.revokedAt)))
          .returning({ id: inv.id });
        if (updated.length !== 1) throw new Error('Invitation revoke did not update exactly one row');
        await this.audit.record(
          {
            workspaceId,
            actor: ctx.actor,
            action: 'member.invitation_revoked',
            targetType: 'invitation',
            targetId: id,
            severity: 'security',
            requestId: ctx.requestId,
            metadata: { email: row.email, role: row.role, reason: 'owner_revoked', invitationId: id },
          },
          tx,
        );
      }
      return this.findDto(tx, id);
    });
  }

  private async findDto(db: DbOrTx, id: string): Promise<InvitationDto> {
    const [row] = await db
      .select(dtoSelection)
      .from(inv)
      .innerJoin(inviter, eq(inviter.id, inv.invitedByUserId))
      .where(eq(inv.id, id))
      .limit(1);
    if (!row) throw AppError.notFound('Invitation');
    return toInvitationDto(row as DtoRow);
  }
}
