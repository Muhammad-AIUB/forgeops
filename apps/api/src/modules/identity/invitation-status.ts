import { sql } from 'drizzle-orm';
import type { InvitationStatus } from '@forgeops/contracts';
import { userInvitations as inv } from './identity.schema';

/**
 * Derived invitation status (ADR-026 §2), evaluated with the database clock, in this order:
 * ACCEPTED if accepted; else EXPIRED if it expired before it was revoked (or was never revoked and its time has
 * passed); else REVOKED if revoked while pending; else PENDING. A terminal status never changes: an expired row that
 * is superseded later stays EXPIRED.
 */
export const invitationStatusSql = sql<InvitationStatus>`case
  when ${inv.acceptedAt} is not null then 'ACCEPTED'
  when ${inv.expiresAt} <= coalesce(${inv.revokedAt}, now()) then 'EXPIRED'
  when ${inv.revokedAt} is not null then 'REVOKED'
  else 'PENDING'
end`;

/**
 * When the invitation became terminal (ADR-026 §2.2), computed, never stored. Matches the derived status:
 * ACCEPTED → accepted_at, REVOKED → revoked_at, EXPIRED → expires_at. For a PENDING row it equals expires_at, which is
 * still in the future.
 */
export const invitationTerminalAtSql = sql<Date>`least(${inv.expiresAt}, coalesce(${inv.acceptedAt}, ${inv.revokedAt}, ${inv.expiresAt}))`.mapWith(
  inv.expiresAt,
);

/** Status PENDING as a filter: not accepted, not revoked, not expired by the database clock (ADR-026 §8). */
export const invitationIsPendingSql = sql<boolean>`(${inv.acceptedAt} is null and ${inv.revokedAt} is null and ${inv.expiresAt} > now())`;

/**
 * Retention (ADR-026 §2.2): terminal for more than one year. The explicit terminal condition is a second guard so a
 * pending row can never match, whatever its other timestamps say.
 */
export const invitationRetentionExpiredSql = sql<boolean>`(
  ${invitationTerminalAtSql} < now() - interval '1 year'
  and (${inv.acceptedAt} is not null or ${inv.revokedAt} is not null or ${inv.expiresAt} <= now())
)`;
