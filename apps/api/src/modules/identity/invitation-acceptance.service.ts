import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  EMAIL_TAKEN,
  INVITATION_BUSY,
  INVITATION_INVALID,
  INVITATION_OUTCOME_UNKNOWN,
  type AcceptInvitationRequest,
  type AcceptInvitationResponse,
  type InvitationPreviewDto,
  type InvitationStatus,
  type Role,
} from '@forgeops/contracts';
import { DRIZZLE, type Database } from '../../common/database/database.module';
import { AppError } from '../../common/errors/app-error';
import { safeError } from '../../common/errors/http-exception.filter';
import { AuditService } from '../audit/audit.service';
import { userInvitations as inv, users } from './identity.schema';
import { invitationIsPendingSql, invitationStatusSql } from './invitation-status';
import { MembersService } from './members.service';
import { PasswordService } from './password.service';
import { hashToken } from './sessions.service';

/**
 * Server-side limits of the acceptance transaction (ADR-026 §7 step 4), set with SET LOCAL so they end with the
 * transaction. A stuck row lock or statement cannot hold the request: the transaction is rolled back and the
 * client gets 503 INVITATION_BUSY, with the invitation unchanged.
 */
export const ACCEPT_STATEMENT_TIMEOUT_MS = 5_000;
export const ACCEPT_LOCK_TIMEOUT_MS = 3_000;

const INVALID_MESSAGE = 'This invitation link is invalid or has expired. Ask your workspace Owner for a new one.';
const EMAIL_TAKEN_MESSAGE = 'An account with this email already exists. Try signing in, or contact your workspace Owner.';

/** Reason recorded in `member.invitation_rejected` (ADR-026 §9). Never returned to the client. */
export type RejectionReason = 'unknown' | 'expired' | 'revoked' | 'used' | 'email_taken';

interface InvitationRef {
  id: string;
  workspaceId: string;
  role: Role;
  status: InvitationStatus;
}

const invalid = (): AppError => AppError.badRequest(INVITATION_INVALID, INVALID_MESSAGE);
const emailTaken = (): AppError => AppError.conflict(EMAIL_TAKEN, EMAIL_TAKEN_MESSAGE);

/** No pending row matched the locking SELECT: the invitation is not acceptable (reason classified after rollback). */
class NotAcceptable extends Error {}

function pgCode(err: unknown): string | undefined {
  const code = (e: unknown): unknown => (e !== null && typeof e === 'object' ? (e as { code?: unknown }).code : undefined);
  const cause = err !== null && typeof err === 'object' ? (err as { cause?: unknown }).cause : undefined;
  const value = code(err) ?? code(cause);
  return typeof value === 'string' ? value : undefined;
}

/** lock_not_available (lock_timeout) or query_canceled (statement_timeout): rolled back, nothing committed. */
const isTimeout = (err: unknown): boolean => ['55P03', '57014'].includes(pgCode(err) ?? '');

function reasonFor(ref: InvitationRef | undefined): RejectionReason {
  switch (ref?.status) {
    case 'ACCEPTED':
      return 'used';
    case 'EXPIRED':
      return 'expired';
    case 'REVOKED':
      return 'revoked';
    default:
      return 'unknown';
  }
}

/**
 * Public invitation preview and acceptance (ADR-026 §6, §7). The raw token is hashed first and is never stored,
 * logged, audited or returned; responses never contain the token or its hash.
 */
@Injectable()
export class InvitationAcceptanceService {
  private readonly logger = new Logger(InvitationAcceptanceService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly members: MembersService,
    private readonly passwords: PasswordService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Shows a PENDING invitation to the token holder. Unknown, expired, revoked and used tokens all get the same
   * 400 INVITATION_INVALID; 409 EMAIL_TAKEN if a user with the invited email exists, so the invitee learns it before
   * choosing a password (ADR-026 §6). Read-only: writes nothing.
   */
  async preview(token: string): Promise<InvitationPreviewDto> {
    const [row] = await this.db
      .select({ email: inv.email, displayName: inv.displayName, role: inv.role, expiresAt: inv.expiresAt })
      .from(inv)
      .where(and(eq(inv.tokenHash, hashToken(token)), invitationIsPendingSql))
      .limit(1);
    if (!row) throw invalid();
    const [existing] = await this.db.select({ id: users.id }).from(users).where(eq(users.email, row.email)).limit(1);
    if (existing) throw emailTaken();
    return { email: row.email, displayName: row.displayName, role: row.role, expiresAt: row.expiresAt.toISOString() };
  }

  /**
   * Accepts an invitation following ADR-026 §7:
   * 1. (validated by the controller) 2. cheap unlocked pre-check, so invalid tokens never cost an Argon2id hash;
   * 3. hash the password outside the transaction; 4. one transaction: lock and verify the row (`FOR UPDATE`, pending
   * by the database clock) → create the user from the locked row's email and role through
   * `MembersService.insertMember` → consume (`accepted_at`, `accepted_user_id`) → `member.invitation_accepted` →
   * commit. Any failure rolls back all of it, so the invitation stays usable. A rejected attempt is audited after the
   * rollback, in its own write. No session is created.
   */
  async accept(input: AcceptInvitationRequest, requestId: string | null): Promise<AcceptInvitationResponse> {
    const tokenHash = hashToken(input.token);

    // 2. Pre-check: an optimisation only; the transaction checks everything again.
    const pre = await this.findRef(tokenHash);
    if (pre?.status !== 'PENDING') {
      await this.recordRejected(reasonFor(pre), pre, requestId);
      throw invalid();
    }

    // 3. Argon2id outside the transaction, so the row lock is held briefly.
    const passwordHash = await this.passwords.hash(input.password);

    // 4. The acceptance transaction.
    // Assigned inside the transaction callback; read after a rollback to describe the rejected attempt.
    let locked = undefined as { id: string; workspaceId: string; role: Role } | undefined;
    let committing = false as boolean;
    try {
      const result = await this.db.transaction(async (tx) => {
        await tx.execute(
          sql`select set_config('statement_timeout', ${String(ACCEPT_STATEMENT_TIMEOUT_MS)}, true),
                     set_config('lock_timeout', ${String(ACCEPT_LOCK_TIMEOUT_MS)}, true)`,
        );

        // 4.1 Lock and verify in one statement, against the database clock. A concurrent accept, revoke or supersede
        // that commits first makes PostgreSQL re-check this WHERE on the new row version and return nothing.
        const [row] = await tx
          .select({ id: inv.id, workspaceId: inv.workspaceId, email: inv.email, role: inv.role })
          .from(inv)
          .where(and(eq(inv.tokenHash, tokenHash), isNull(inv.acceptedAt), isNull(inv.revokedAt), sql`${inv.expiresAt} > now()`))
          .for('update');
        if (!row) throw new NotAcceptable();
        locked = { id: row.id, workspaceId: row.workspaceId, role: row.role };

        // 4.2 Create the user with the workspace, email and role of the locked row, never from the request: the invitee
        // joins exactly the inviting Owner's workspace (ADR-027).
        const user = await this.members.insertMember(
          tx,
          { workspaceId: row.workspaceId, email: row.email, displayName: input.displayName, role: row.role, passwordHash },
          { actor: null, requestId, workspaceId: row.workspaceId },
          'invitation',
        );

        // 4.3 Consume. accepted_at and accepted_user_id are set together, so the check constraint always holds.
        const consumed = await tx
          .update(inv)
          .set({ acceptedAt: sql`now()`, acceptedUserId: user.id })
          .where(and(eq(inv.id, row.id), isNull(inv.acceptedAt), isNull(inv.revokedAt)))
          .returning({ id: inv.id });
        if (consumed.length !== 1) throw new Error('Invitation consume did not update exactly one row');

        // 4.4 Audit the acceptance in the same transaction.
        await this.audit.record(
          {
            workspaceId: row.workspaceId,
            actor: { id: user.id, name: user.displayName },
            action: 'member.invitation_accepted',
            targetType: 'invitation',
            targetId: row.id,
            severity: 'security',
            requestId,
            metadata: { email: row.email, role: row.role, invitationId: row.id },
          },
          tx,
        );
        committing = true; // 4.5 Drizzle sends COMMIT after this callback returns.
        return { email: row.email };
      });
      return result;
    } catch (err) {
      if (committing) {
        // The connection failed during COMMIT: the outcome is unknown. Do not retry (ADR-026 §7).
        this.logger.error({ err: safeError(err) }, 'Invitation acceptance commit outcome unknown');
        throw AppError.unavailable(
          INVITATION_OUTCOME_UNKNOWN,
          'Your account may have been created. Try signing in; if that fails, open the link again.',
        );
      }
      // Everything below runs after the rollback.
      if (err instanceof NotAcceptable) {
        const ref = await this.findRef(tokenHash);
        await this.recordRejected(reasonFor(ref), ref, requestId);
        throw invalid();
      }
      if (err instanceof AppError && err.code === EMAIL_TAKEN) {
        await this.recordRejected('email_taken', locked, requestId);
        throw emailTaken();
      }
      if (isTimeout(err)) {
        throw AppError.unavailable(INVITATION_BUSY, 'The invitation could not be processed right now. Try again in a moment.');
      }
      throw err;
    }
  }

  private async findRef(tokenHash: string): Promise<InvitationRef | undefined> {
    const [row] = await this.db
      .select({ id: inv.id, workspaceId: inv.workspaceId, role: inv.role, status: invitationStatusSql })
      .from(inv)
      .where(eq(inv.tokenHash, tokenHash))
      .limit(1);
    return row;
  }

  /**
   * `member.invitation_rejected` (ADR-026 §9): written in its own statement, never inside the acceptance transaction,
   * so a rollback cannot erase it. It describes an attempt that changed nothing. A failure to write it is logged and
   * does not replace the rejection the client gets.
   */
  private async recordRejected(
    reason: RejectionReason,
    ref: Pick<InvitationRef, 'id' | 'workspaceId' | 'role'> | undefined,
    requestId: string | null,
  ): Promise<void> {
    try {
      await this.audit.record({
        // A matched invitation's workspace sees the attempt; an unknown token belongs to no workspace.
        workspaceId: ref?.workspaceId ?? null,
        actor: null,
        action: 'member.invitation_rejected',
        targetType: 'invitation',
        targetId: ref?.id ?? null,
        outcome: 'denied',
        severity: 'security',
        requestId,
        metadata: ref ? { reason, invitationId: ref.id, role: ref.role } : { reason },
      });
    } catch (err) {
      this.logger.error({ err: safeError(err) }, 'Could not record member.invitation_rejected');
    }
  }
}
