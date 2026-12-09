import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDatabase, type Database } from '../../src/common/database/database.module';
import { AuditService } from '../../src/modules/audit/audit.service';
import {
  INVITATIONS_PURGED_ACTION,
  purgeInvitations,
  runInvitationPurgeCommand,
} from '../../src/modules/identity/invitation-purge';
import { createUser, resetDatabase } from '../support/test-app';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * ADR-026 §2.2 retention cleanup against PostgreSQL 16: dry run changes nothing; --apply deletes only rows terminal
 * for more than one year (database clock), never a pending row, in one transaction with one
 * member.invitations_purged audit event; audit events are never deleted; repeated runs are safe.
 */
describe('ADR-026 invitation purge', () => {
  let pool: Pool;
  let db: Database;
  let audit: AuditService;
  let ownerId: string;
  let otherId: string;
  let seq = 0;
  /** Database clock minus one year, read once per test; fixtures are placed around it with minute-or-more margins. */
  let cutoff: number;
  let now: number;

  beforeAll(() => {
    pool = new Pool({ connectionString: inject('databaseUrl'), max: 2 });
    db = createDatabase(pool);
    audit = new AuditService(db, pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDatabase(pool);
    ownerId = (await createUser(pool, { email: 'owner@example.test', role: 'OWNER' })).id;
    otherId = (await createUser(pool, { email: 'other@example.test', role: 'OPERATOR' })).id;
    const { rows } = await pool.query<{ now: Date; cutoff: Date }>(`select now() as now, now() - interval '1 year' as cutoff`);
    now = rows[0]!.now.getTime();
    cutoff = rows[0]!.cutoff.getTime();
  });

  interface InviteFields {
    email?: string;
    createdAt: number;
    expiresAt: number;
    acceptedAt?: number;
    revokedAt?: number;
    revokedReason?: 'owner_revoked' | 'superseded';
  }

  const insertInvite = async (f: InviteFields): Promise<string> => {
    seq += 1;
    const ts = (v: number | undefined) => (v === undefined ? null : new Date(v));
    const { rows } = await pool.query<{ id: string }>(
      `insert into user_invitations (email, role, token_hash, invited_by_user_id, created_at, expires_at,
         accepted_at, accepted_user_id, revoked_at, revoked_by_user_id, revoked_reason, workspace_id)
       values ($1, 'OPERATOR', $2, $3, $4, $5, $6, $7, $8, $9, $10, (select workspace_id from users where id = $3)) returning id`,
      [
        f.email ?? `invitee-${seq}@example.test`,
        `secret-hash-${seq}-${Date.now()}`,
        ownerId,
        ts(f.createdAt),
        ts(f.expiresAt),
        ts(f.acceptedAt),
        f.acceptedAt === undefined ? null : otherId,
        ts(f.revokedAt),
        f.revokedAt === undefined ? null : ownerId,
        f.revokedAt === undefined ? null : (f.revokedReason ?? 'owner_revoked'),
      ],
    );
    return rows[0]!.id;
  };

  const invitationIds = async (): Promise<string[]> =>
    (await pool.query<{ id: string }>(`select id from user_invitations order by id`)).rows.map((r) => r.id);
  const auditRows = async () =>
    (await pool.query<{ id: string; action: string }>(`select id, action from audit_events order by occurred_at, id`)).rows;
  const purgeEvents = async () =>
    (
      await pool.query<{ actor_id: string | null; actor_name: string | null; target_type: string; severity: string; outcome: string; metadata: unknown }>(
        `select actor_id, actor_name, target_type, severity, outcome, metadata from audit_events where action = $1 order by occurred_at, id`,
        [INVITATIONS_PURGED_ACTION],
      )
    ).rows;

  /** One row of every kind; returns the ids that are eligible for deletion. */
  async function seedMixed(): Promise<{ eligible: Set<string>; kept: Set<string> }> {
    const eligible = new Set([
      // Accepted more than a year ago.
      await insertInvite({ createdAt: cutoff - 3 * DAY, expiresAt: cutoff, acceptedAt: cutoff - 2 * DAY }),
      // Revoked by an Owner more than a year ago.
      await insertInvite({ createdAt: cutoff - 30 * DAY, expiresAt: cutoff - 27 * DAY, revokedAt: cutoff - 29 * DAY }),
      // Expired more than a year ago, never revoked.
      await insertInvite({ createdAt: cutoff - 3 * DAY - HOUR, expiresAt: cutoff - HOUR }),
      // Expired more than a year ago and superseded only yesterday: terminal_at is expires_at, so it is eligible.
      await insertInvite({ createdAt: cutoff - 4 * DAY, expiresAt: cutoff - DAY, revokedAt: now - DAY, revokedReason: 'superseded' }),
    ]);
    const kept = new Set([
      // Recently terminal: accepted, revoked, expired.
      await insertInvite({ createdAt: now - 5 * DAY, expiresAt: now - 2 * DAY, acceptedAt: now - 4 * DAY }),
      await insertInvite({ createdAt: now - 5 * DAY, expiresAt: now + DAY, revokedAt: now - 4 * DAY }),
      await insertInvite({ createdAt: now - 10 * DAY, expiresAt: now - 7 * DAY }),
      // Pending, and pending with created_at backdated by two years (expires_at still in the future).
      await insertInvite({ createdAt: now, expiresAt: now + 72 * HOUR }),
      await insertInvite({ createdAt: now - 730 * DAY, expiresAt: now + DAY }),
    ]);
    return { eligible, kept };
  }

  it('dry run reports the eligible count and changes nothing', async () => {
    const { eligible } = await seedMixed();
    await audit.record({ workspaceId: null, actor: null, action: 'test.preexisting', targetType: 'test' });
    const idsBefore = await invitationIds();
    const auditBefore = await auditRows();

    const result = await purgeInvitations(db, audit, { apply: false });

    expect(result.applied).toBe(false);
    expect(result.count).toBe(eligible.size);
    expect(Math.abs(Date.parse(result.cutoff) - cutoff)).toBeLessThan(MINUTE);
    expect(await invitationIds()).toEqual(idsBefore);
    expect(await auditRows()).toEqual(auditBefore);
  });

  it('--apply deletes only eligible terminal rows and records one audit event in the same transaction', async () => {
    const { eligible, kept } = await seedMixed();
    await audit.record({ workspaceId: null, actor: null, action: 'test.preexisting', targetType: 'test' });
    const auditBefore = await auditRows();

    const result = await purgeInvitations(db, audit, { apply: true });

    expect(result).toMatchObject({ applied: true, count: eligible.size });
    expect(new Set(await invitationIds())).toEqual(kept);
    // Audit events are never deleted; exactly one event is added.
    const auditAfter = await auditRows();
    expect(auditAfter.slice(0, auditBefore.length)).toEqual(auditBefore);
    expect(auditAfter).toHaveLength(auditBefore.length + 1);
    expect(await purgeEvents()).toEqual([
      {
        actor_id: null,
        actor_name: null,
        target_type: 'invitation',
        severity: 'security',
        outcome: 'success',
        metadata: { count: eligible.size, cutoff: result.cutoff },
      },
    ]);
  });

  it('retention boundary: terminal just before the one-year cutoff is eligible, just after is not', async () => {
    const before = [
      await insertInvite({ createdAt: cutoff - 3 * DAY, expiresAt: cutoff - MINUTE }),
      await insertInvite({ createdAt: cutoff - 3 * DAY, expiresAt: cutoff + DAY, acceptedAt: cutoff - MINUTE }),
      await insertInvite({ createdAt: cutoff - 3 * DAY, expiresAt: cutoff + DAY, revokedAt: cutoff - MINUTE }),
    ];
    const after = [
      await insertInvite({ createdAt: cutoff - 3 * DAY, expiresAt: cutoff + 5 * MINUTE }),
      await insertInvite({ createdAt: cutoff - 3 * DAY, expiresAt: cutoff + DAY, acceptedAt: cutoff + 5 * MINUTE }),
      await insertInvite({ createdAt: cutoff - 3 * DAY, expiresAt: cutoff + DAY, revokedAt: cutoff + 5 * MINUTE }),
    ];

    expect((await purgeInvitations(db, audit, { apply: false })).count).toBe(before.length);
    const result = await purgeInvitations(db, audit, { apply: true });
    expect(result.count).toBe(before.length);
    expect(new Set(await invitationIds())).toEqual(new Set(after));
  });

  it('never deletes a pending invitation, whatever its created_at', async () => {
    const pending = [
      await insertInvite({ createdAt: now, expiresAt: now + 72 * HOUR }),
      await insertInvite({ createdAt: now - 730 * DAY, expiresAt: now + MINUTE * 10 }),
      await insertInvite({ createdAt: cutoff - 365 * DAY, expiresAt: now + 7 * DAY }),
    ];

    expect((await purgeInvitations(db, audit, { apply: false })).count).toBe(0);
    expect((await purgeInvitations(db, audit, { apply: true })).count).toBe(0);
    expect(new Set(await invitationIds())).toEqual(new Set(pending));
    const status = await pool.query<{ n: number }>(
      `select count(*)::int as n from user_invitations where accepted_at is null and revoked_at is null and expires_at > now()`,
    );
    expect(status.rows[0]!.n).toBe(pending.length);
  });

  it('is safe to run repeatedly: a second apply deletes nothing and changes no invitation', async () => {
    const { eligible, kept } = await seedMixed();

    const first = await purgeInvitations(db, audit, { apply: true });
    const second = await purgeInvitations(db, audit, { apply: true });
    const dryAfter = await purgeInvitations(db, audit, { apply: false });

    expect(first.count).toBe(eligible.size);
    expect(second.count).toBe(0);
    expect(dryAfter.count).toBe(0);
    expect(new Set(await invitationIds())).toEqual(kept);
    // Each applied run is audited, with its own count.
    expect((await purgeEvents()).map((e) => (e.metadata as { count: number }).count)).toEqual([eligible.size, 0]);
  });

  it('rolls back the delete when the audit event cannot be written', async () => {
    const { eligible, kept } = await seedMixed();
    const failingAudit = {
      record: async () => {
        throw new Error('audit write failed');
      },
    } as unknown as AuditService;

    await expect(purgeInvitations(db, failingAudit, { apply: true })).rejects.toThrow('audit write failed');

    expect(new Set(await invitationIds())).toEqual(new Set([...eligible, ...kept]));
    expect(await purgeEvents()).toEqual([]);
  });

  describe('command', () => {
    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runInvitationPurgeCommand(argv, { databaseUrl: inject('databaseUrl'), out: (l) => out.push(l), err: (l) => err.push(l) });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };

    it('is a dry run by default and prints aggregate counts only', async () => {
      const { eligible } = await seedMixed();
      const idsBefore = await invitationIds();

      const dry = await run([]);

      expect(dry.code).toBe(0);
      expect(dry.err).toBe('');
      expect(dry.out).toContain(`Dry run: ${eligible.size} invitation records`);
      expect(dry.out).toContain('Nothing was changed');
      expect(await invitationIds()).toEqual(idsBefore);
      expect(await purgeEvents()).toEqual([]);
    });

    it('--apply deletes and reports, and never prints emails, token hashes or ids', async () => {
      const { eligible, kept } = await seedMixed();
      const sensitive = (
        await pool.query<{ id: string; email: string; token_hash: string }>(`select id, email, token_hash from user_invitations`)
      ).rows.flatMap((r) => [r.id, r.email, r.token_hash]);

      const applied = await run(['--apply']);
      const again = await run(['--apply']);

      expect(applied.code).toBe(0);
      expect(applied.out).toContain(`Deleted ${eligible.size} invitation records`);
      expect(again.out).toContain('Deleted 0 invitation records');
      expect(new Set(await invitationIds())).toEqual(kept);
      for (const value of sensitive) {
        expect(applied.out + applied.err + again.out + again.err).not.toContain(value);
      }
    });

    it('rejects unknown arguments without touching the database', async () => {
      const { eligible, kept } = await seedMixed();

      const typo = await run(['--aply']);

      expect(typo.code).toBe(2);
      expect(typo.err).toContain('Unknown argument');
      expect(typo.err).not.toContain('--aply');
      expect(new Set(await invitationIds())).toEqual(new Set([...eligible, ...kept]));
    });
  });
});
