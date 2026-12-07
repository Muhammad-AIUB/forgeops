import { sql } from 'drizzle-orm';
import { boolean, check, index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/** Identity module tables (DATA_ARCHITECTURE.md §2). Only the Identity module reads or writes them. */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Stored normalised (trimmed, lower-cased; ADR-026 §2.1); unique. */
    email: text('email').notNull().unique(),
    displayName: text('display_name').notNull(),
    /** Argon2id PHC string. Never returned by any API. */
    passwordHash: text('password_hash').notNull(),
    role: text('role', { enum: ['OWNER', 'OPERATOR'] }).notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('users_role_check', sql`${t.role} in ('OWNER', 'OPERATOR')`),
    // With this check the existing unique constraint on email is effectively case-insensitive (ADR-026 §2.1).
    check('users_email_normalized_check', sql`${t.email} = lower(btrim(${t.email}))`),
  ],
);

/** Opaque, database-backed sessions (ADR-010). Only the SHA-256 hash of the token is stored. */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    /** Absolute expiry (12 h by default). Idle expiry is derived from lastSeenAt. */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: text('revoked_reason'),
    userAgent: text('user_agent'),
  },
  (t) => [index('sessions_user_id_idx').on(t.userId)],
);

/**
 * Owner-issued invitations (ADR-026 §2). Only the SHA-256 hash of the token is stored. Status is derived, never
 * stored (see invitation-status.ts). Foreign keys point only to `users`, which this module owns (ADR-003).
 */
export const userInvitations = pgTable(
  'user_invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    displayName: text('display_name'),
    role: text('role', { enum: ['OWNER', 'OPERATOR'] }).notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    invitedByUserId: uuid('invited_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedUserId: uuid('accepted_user_id').references(() => users.id),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedByUserId: uuid('revoked_by_user_id').references(() => users.id),
    revokedReason: text('revoked_reason', { enum: ['owner_revoked', 'superseded'] }),
  },
  (t) => [
    check('user_invitations_email_normalized_check', sql`${t.email} = lower(btrim(${t.email}))`),
    check('user_invitations_role_check', sql`${t.role} in ('OWNER', 'OPERATOR')`),
    check('user_invitations_revoked_reason_check', sql`${t.revokedReason} in ('owner_revoked', 'superseded')`),
    check('user_invitations_not_accepted_and_revoked_check', sql`not (${t.acceptedAt} is not null and ${t.revokedAt} is not null)`),
    check('user_invitations_accepted_user_check', sql`${t.acceptedAt} is null or ${t.acceptedUserId} is not null`),
    check(
      'user_invitations_revoked_by_check',
      sql`${t.revokedAt} is null or (${t.revokedByUserId} is not null and ${t.revokedReason} is not null)`,
    ),
    // At most one open invitation per email. "Open" includes an expired row never accepted or revoked, because an
    // index predicate cannot use now(); a new invitation supersedes it (ADR-026 §2).
    uniqueIndex('user_invitations_open_email_idx')
      .on(t.email)
      .where(sql`${t.acceptedAt} is null and ${t.revokedAt} is null`),
    index('user_invitations_invited_by_user_id_idx').on(t.invitedByUserId),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type UserInvitationRow = typeof userInvitations.$inferSelect;
