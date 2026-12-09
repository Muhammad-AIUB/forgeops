import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDatabase, type Database } from '../../src/common/database/database.module';
import { userInvitations } from '../../src/modules/identity/identity.schema';
import {
  invitationIsPendingSql,
  invitationRetentionExpiredSql,
  invitationStatusSql,
  invitationTerminalAtSql,
} from '../../src/modules/identity/invitation-status';
import { createUser, resetDatabase, TEST_WORKSPACE_ID } from '../support/test-app';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * ADR-026 Phase 1: the user_invitations table, the email normalisation checks on both Identity tables and the
 * derived status / terminal_at expressions, exercised against PostgreSQL 16.
 */
describe('ADR-026 invitation schema', () => {
  let pool: Pool;
  let db: Database;
  let ownerId: string;
  let otherId: string;
  let seq = 0;

  beforeAll(() => {
    pool = new Pool({ connectionString: inject('databaseUrl'), max: 2 });
    db = createDatabase(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    ownerId = (await createUser(pool, { email: 'owner@example.test', role: 'OWNER' })).id;
    otherId = (await createUser(pool, { email: 'other@example.test', role: 'OPERATOR' })).id;
  });

  interface InviteFields {
    email?: string;
    role?: string;
    createdAt?: Date;
    expiresAt?: Date;
    acceptedAt?: Date | null;
    acceptedUserId?: string | null;
    revokedAt?: Date | null;
    revokedByUserId?: string | null;
    revokedReason?: string | null;
  }

  /** Inserts one row with raw SQL, so the database constraints (not application code) decide. */
  const insertInvite = async (f: InviteFields = {}): Promise<string> => {
    seq += 1;
    const now = Date.now();
    const { rows } = await pool.query<{ id: string }>(
      `insert into user_invitations (email, role, token_hash, invited_by_user_id, created_at, expires_at,
         accepted_at, accepted_user_id, revoked_at, revoked_by_user_id, revoked_reason, workspace_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, (select workspace_id from users where id = $4)) returning id`,
      [
        f.email ?? `invitee-${seq}@example.test`,
        f.role ?? 'OPERATOR',
        `hash-${seq}-${now}`,
        ownerId,
        f.createdAt ?? new Date(now),
        f.expiresAt ?? new Date(now + 72 * HOUR),
        f.acceptedAt ?? null,
        f.acceptedUserId ?? null,
        f.revokedAt ?? null,
        f.revokedByUserId ?? null,
        f.revokedReason ?? null,
      ],
    );
    return rows[0]!.id;
  };

  describe('email normalisation (ADR-026 §2.1)', () => {
    it('users: only trimmed, lower-cased emails can be stored, so case variants cannot coexist', async () => {
      const insertUser = (email: string) =>
        pool.query(`insert into users (email, display_name, password_hash, role, workspace_id) values ($1, 'X', 'hash', 'OPERATOR', $2)`, [
          email,
          TEST_WORKSPACE_ID,
        ]);
      // ADR-026 §2.1 rule is lower(btrim(email)); PostgreSQL btrim() strips spaces only. Other whitespace is removed
      // earlier by emailSchema (JavaScript trim) on every application write path.
      for (const bad of ['A@x.io', ' a@x.io', 'a@x.io ', 'a@X.IO']) {
        await expect(insertUser(bad), bad).rejects.toThrow(/users_email_normalized_check/);
      }
      await insertUser('a@x.io');
      // The existing unique constraint is now effectively case-insensitive.
      await expect(insertUser('A@x.io')).rejects.toThrow(/users_email_normalized_check/);
      await expect(insertUser('a@x.io')).rejects.toThrow(/users_email_unique/);
      await expect(pool.query(`update users set email = 'Owner@example.test' where id = $1`, [ownerId])).rejects.toThrow(
        /users_email_normalized_check/,
      );
    });

    it('user_invitations: the same check rejects non-normalised emails', async () => {
      for (const bad of ['A@x.io', ' a@x.io', 'a@x.io ', 'a@X.IO']) {
        await expect(insertInvite({ email: bad }), bad).rejects.toThrow(/user_invitations_email_normalized_check/);
      }
      await insertInvite({ email: 'a@x.io' });
      const { rows } = await pool.query(`select email from user_invitations`);
      expect(rows).toEqual([{ email: 'a@x.io' }]);
    });
  });

  describe('row constraints (ADR-026 §2)', () => {
    it('limits role and revoked_reason to the known values', async () => {
      await expect(insertInvite({ role: 'ADMIN' })).rejects.toThrow(/user_invitations_role_check/);
      await expect(
        insertInvite({ revokedAt: new Date(), revokedByUserId: ownerId, revokedReason: 'expired' }),
      ).rejects.toThrow(/user_invitations_revoked_reason_check/);
      await insertInvite({ role: 'OWNER' });
      await insertInvite({ revokedAt: new Date(), revokedByUserId: ownerId, revokedReason: 'owner_revoked' });
      await insertInvite({ revokedAt: new Date(), revokedByUserId: ownerId, revokedReason: 'superseded' });
    });

    it('never stores an invitation that is both accepted and revoked', async () => {
      await expect(
        insertInvite({ acceptedAt: new Date(), acceptedUserId: otherId, revokedAt: new Date(), revokedByUserId: ownerId, revokedReason: 'owner_revoked' }),
      ).rejects.toThrow(/user_invitations_not_accepted_and_revoked_check/);
    });

    it('requires accepted_user_id with accepted_at, and revoker plus reason with revoked_at', async () => {
      await expect(insertInvite({ acceptedAt: new Date() })).rejects.toThrow(/user_invitations_accepted_user_check/);
      await expect(insertInvite({ revokedAt: new Date(), revokedReason: 'owner_revoked' })).rejects.toThrow(/user_invitations_revoked_by_check/);
      await expect(insertInvite({ revokedAt: new Date(), revokedByUserId: ownerId })).rejects.toThrow(/user_invitations_revoked_by_check/);
      // Consuming in one statement keeps the accepted_at ⇒ accepted_user_id check true at every moment (§7, step 4.3).
      const id = await insertInvite();
      await expect(pool.query(`update user_invitations set accepted_at = now() where id = $1`, [id])).rejects.toThrow(
        /user_invitations_accepted_user_check/,
      );
      await pool.query(`update user_invitations set accepted_at = now(), accepted_user_id = $2 where id = $1`, [id, otherId]);
    });

    it('keeps token hashes unique and the inviting user referenced (on delete restrict)', async () => {
      await pool.query(
        `insert into user_invitations (email, role, token_hash, invited_by_user_id, expires_at, workspace_id)
         values ('t1@x.io', 'OPERATOR', 'same', $1, now() + interval '1 hour', (select workspace_id from users where id = $1))`,
        [ownerId],
      );
      await expect(
        pool.query(
          `insert into user_invitations (email, role, token_hash, invited_by_user_id, expires_at, workspace_id)
           values ('t2@x.io', 'OPERATOR', 'same', $1, now() + interval '1 hour', (select workspace_id from users where id = $1))`,
          [ownerId],
        ),
      ).rejects.toThrow(/user_invitations_token_hash_unique/);
      await expect(pool.query(`delete from users where id = $1`, [ownerId])).rejects.toThrow(/user_invitations_invited_by_user_id_users_id_fk/);
    });
  });

  describe('open-invitation partial unique index (ADR-026 §2)', () => {
    it('allows at most one open invitation per email, counting an expired row that was never closed', async () => {
      const first = await insertInvite({ email: 'dup@x.io' });
      await expect(insertInvite({ email: 'dup@x.io' })).rejects.toThrow(/user_invitations_open_email_idx/);

      // An expired row that was never accepted or revoked is still "open": the index predicate cannot use now().
      await pool.query(`update user_invitations set created_at = now() - interval '4 days', expires_at = now() - interval '1 day' where id = $1`, [first]);
      await expect(insertInvite({ email: 'dup@x.io' })).rejects.toThrow(/user_invitations_open_email_idx/);

      // Superseding closes it, so a new invitation for the same email can be stored.
      await pool.query(
        `update user_invitations set revoked_at = now(), revoked_by_user_id = $2, revoked_reason = 'superseded' where id = $1`,
        [first, ownerId],
      );
      const second = await insertInvite({ email: 'dup@x.io' });

      // An accepted row is closed as well.
      await pool.query(`update user_invitations set accepted_at = now(), accepted_user_id = $2 where id = $1`, [second, otherId]);
      await insertInvite({ email: 'dup@x.io' });

      const { rows } = await pool.query(
        `select count(*)::int as total, count(*) filter (where accepted_at is null and revoked_at is null)::int as open
         from user_invitations where email = 'dup@x.io'`,
      );
      expect(rows[0]).toEqual({ total: 3, open: 1 });
    });

    it('does not restrict different emails or closed rows', async () => {
      await insertInvite({ email: 'one@x.io' });
      await insertInvite({ email: 'two@x.io' });
      const revoked = { revokedAt: new Date(), revokedByUserId: ownerId, revokedReason: 'owner_revoked' };
      await insertInvite({ email: 'one@x.io', ...revoked });
      await insertInvite({ email: 'one@x.io', ...revoked });
      const index = await pool.query<{ indexdef: string }>(`select indexdef from pg_indexes where indexname = 'user_invitations_open_email_idx'`);
      expect(index.rows[0]!.indexdef).toMatch(/UNIQUE INDEX .* \(workspace_id, email\) WHERE \(\(accepted_at IS NULL\) AND \(revoked_at IS NULL\)\)/);
    });
  });

  describe('derived status and terminal_at (ADR-026 §2, §2.2)', () => {
    it('derives each status in the ADR order and a terminal_at that matches it', async () => {
      const now = Date.now();
      const at = (offset: number) => new Date(now + offset);
      const revokedBy = { revokedByUserId: ownerId };
      const cases = [
        { name: 'pending', f: { expiresAt: at(72 * HOUR) }, status: 'PENDING', terminalAt: at(72 * HOUR), pending: true },
        {
          name: 'accepted',
          f: { createdAt: at(-2 * DAY), expiresAt: at(DAY), acceptedAt: at(-DAY), acceptedUserId: otherId },
          status: 'ACCEPTED',
          terminalAt: at(-DAY),
          pending: false,
        },
        {
          name: 'accepted, expiry since passed',
          f: { createdAt: at(-5 * DAY), expiresAt: at(-2 * DAY), acceptedAt: at(-4 * DAY), acceptedUserId: otherId },
          status: 'ACCEPTED',
          terminalAt: at(-4 * DAY),
          pending: false,
        },
        {
          name: 'revoked while pending',
          f: { expiresAt: at(DAY), revokedAt: at(-HOUR), revokedReason: 'owner_revoked', ...revokedBy },
          status: 'REVOKED',
          terminalAt: at(-HOUR),
          pending: false,
        },
        {
          name: 'revoked while pending, expiry since passed (stays REVOKED)',
          f: { createdAt: at(-5 * DAY), expiresAt: at(-2 * DAY), revokedAt: at(-3 * DAY), revokedReason: 'owner_revoked', ...revokedBy },
          status: 'REVOKED',
          terminalAt: at(-3 * DAY),
          pending: false,
        },
        {
          name: 'expired, never revoked',
          f: { createdAt: at(-4 * DAY), expiresAt: at(-HOUR) },
          status: 'EXPIRED',
          terminalAt: at(-HOUR),
          pending: false,
        },
        {
          name: 'expired, then superseded (stays EXPIRED)',
          f: { createdAt: at(-4 * DAY), expiresAt: at(-2 * HOUR), revokedAt: at(-HOUR), revokedReason: 'superseded', ...revokedBy },
          status: 'EXPIRED',
          terminalAt: at(-2 * HOUR),
          pending: false,
        },
        {
          name: 'revoked at the exact expiry instant (EXPIRED)',
          f: { createdAt: at(-4 * DAY), expiresAt: at(-HOUR), revokedAt: at(-HOUR), revokedReason: 'owner_revoked', ...revokedBy },
          status: 'EXPIRED',
          terminalAt: at(-HOUR),
          pending: false,
        },
      ];
      const ids = new Map<string, (typeof cases)[number]>();
      for (const c of cases) ids.set(await insertInvite(c.f), c);

      const rows = await db
        .select({ id: userInvitations.id, status: invitationStatusSql, terminalAt: invitationTerminalAtSql, pending: invitationIsPendingSql })
        .from(userInvitations);
      expect(rows).toHaveLength(cases.length);
      for (const row of rows) {
        const c = ids.get(row.id)!;
        expect({ case: c.name, status: row.status, terminalAt: row.terminalAt.toISOString(), pending: row.pending }).toEqual({
          case: c.name,
          status: c.status,
          terminalAt: c.terminalAt.toISOString(),
          pending: c.pending,
        });
      }
    });

    it('a status, once terminal, does not change when the row is later superseded or time passes', async () => {
      const id = await insertInvite({ createdAt: new Date(Date.now() - 4 * DAY), expiresAt: new Date(Date.now() - HOUR) });
      const read = async () =>
        (await db.select({ status: invitationStatusSql, terminalAt: invitationTerminalAtSql }).from(userInvitations)).map((r) => ({
          status: r.status,
          terminalAt: r.terminalAt.toISOString(),
        }))[0];
      const before = await read();
      expect(before?.status).toBe('EXPIRED');
      await pool.query(`update user_invitations set revoked_at = now(), revoked_by_user_id = $2, revoked_reason = 'superseded' where id = $1`, [
        id,
        ownerId,
      ]);
      expect(await read()).toEqual(before);
    });

    it('retention: only rows terminal for more than one year are eligible; a pending row never is', async () => {
      const now = Date.now();
      const at = (offset: number) => new Date(now + offset);
      const revokedBy = { revokedByUserId: ownerId };
      const eligible = new Set([
        await insertInvite({ createdAt: at(-402 * DAY), expiresAt: at(-399 * DAY), acceptedAt: at(-400 * DAY), acceptedUserId: otherId }),
        await insertInvite({ createdAt: at(-369 * DAY), expiresAt: at(-366 * DAY) }),
        await insertInvite({ createdAt: at(-800 * DAY), expiresAt: at(-797 * DAY), revokedAt: at(-799 * DAY), revokedReason: 'owner_revoked', ...revokedBy }),
        // Expired more than a year ago and superseded only recently: terminal_at is expires_at.
        await insertInvite({ createdAt: at(-372 * DAY), expiresAt: at(-369 * DAY), revokedAt: at(-DAY), revokedReason: 'superseded', ...revokedBy }),
      ]);
      // Not eligible: recently terminal, pending, and a pending fixture whose created_at is backdated by two years.
      await insertInvite({ createdAt: at(-10 * DAY), expiresAt: at(-7 * DAY) });
      await insertInvite({ createdAt: at(-5 * DAY), expiresAt: at(DAY), acceptedAt: at(-4 * DAY), acceptedUserId: otherId });
      await insertInvite({ expiresAt: at(72 * HOUR) });
      await insertInvite({ createdAt: at(-730 * DAY), expiresAt: at(DAY) });

      const rows = await db.select({ id: userInvitations.id, purge: invitationRetentionExpiredSql }).from(userInvitations);
      expect(rows).toHaveLength(8);
      for (const row of rows) expect(row.purge, row.id).toBe(eligible.has(row.id));
    });
  });
});
