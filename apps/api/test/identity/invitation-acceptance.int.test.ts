import { createHash, randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import { CSRF_HEADER, SESSION_COOKIE, type CreateInvitationResponse, type InvitationDto, type Page } from '@forgeops/contracts';
import { AuditService, type AuditRecordInput } from '../../src/modules/audit/audit.service';
import { PasswordService } from '../../src/modules/identity/password.service';
import { anonymous, createUser, login, resetDatabase, startTestApp, TEST_WORKSPACE_ID, type Session, type TestContext } from '../support/test-app';

const HOUR = 3_600_000;
const NEW_PASSWORD = 'invited-user-long-password';
const INVALID_MESSAGE = 'This invitation link is invalid or has expired. Ask your workspace Owner for a new one.';
const EMAIL_TAKEN_MESSAGE = 'An account with this email already exists. Try signing in, or contact your workspace Owner.';
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const newToken = (): string => randomBytes(32).toString('base64url');

type Anonymous = Awaited<ReturnType<typeof anonymous>>;

/**
 * ADR-026 Phase 3: public invitation preview and acceptance against PostgreSQL 16 — the §7 acceptance transaction
 * (row lock, member creation through MembersService.insertMember, consumption and audit in one transaction), its
 * rollback guarantees, the rejected-attempt audit written after rollback, concurrency and token secrecy.
 */
describe('ADR-026 — public invitation preview and acceptance', () => {
  let ctx: TestContext;
  let ownerId: string;
  let owner: Session;
  let anon: Anonymous;

  beforeAll(async () => {
    ctx = await startTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.pool);
    ownerId = (await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER', displayName: 'Olivia Owner' })).id;
    owner = await login(ctx.app, 'owner@example.test');
    anon = await anonymous(ctx.app);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const preview = (body: Record<string, unknown>, a: Anonymous = anon) => a.agent.post('/api/v1/auth/invitations/preview').set(CSRF_HEADER, a.csrf).send(body);
  const accept = (body: Record<string, unknown>, a: Anonymous = anon) => a.agent.post('/api/v1/auth/invitations/accept').set(CSRF_HEADER, a.csrf).send(body);
  const acceptToken = (token: string, displayName = 'Ivy Invitee') => accept({ token, displayName, password: NEW_PASSWORD });

  /** Creates an invitation through the real Owner endpoint. */
  const invite = async (email = 'invitee@example.test', role: 'OWNER' | 'OPERATOR' = 'OPERATOR', displayName?: string): Promise<CreateInvitationResponse> => {
    const res = await owner.agent
      .post('/api/v1/members/invitations')
      .set(CSRF_HEADER, owner.csrf)
      .send({ email, role, ...(displayName ? { displayName } : {}) });
    expect(res.status).toBe(201);
    return res.body as CreateInvitationResponse;
  };

  /** Inserts an invitation with a known token directly in SQL (test fixture for terminal states). */
  const insertInvite = async (state: 'expired' | 'revoked' | 'superseded' | 'accepted', email: string): Promise<{ id: string; token: string }> => {
    const token = newToken();
    const now = Date.now();
    const created = new Date(now - 100 * HOUR);
    const expires = state === 'expired' ? new Date(now - HOUR) : new Date(now + 72 * HOUR);
    const acceptedUserId = state === 'accepted' ? (await createUser(ctx.pool, { email, role: 'OPERATOR' })).id : null;
    const revoked = state === 'revoked' ? 'owner_revoked' : state === 'superseded' ? 'superseded' : null;
    const { rows } = await ctx.pool.query<{ id: string }>(
      `insert into user_invitations (email, role, token_hash, invited_by_user_id, created_at, expires_at,
         accepted_at, accepted_user_id, revoked_at, revoked_by_user_id, revoked_reason, workspace_id)
       values ($1, 'OPERATOR', $2, $3, $4, $5, $6, $7, $8, $9, $10, (select workspace_id from users where id = $3)) returning id`,
      [
        email,
        sha256(token),
        ownerId,
        created,
        expires,
        acceptedUserId ? new Date(now - HOUR) : null,
        acceptedUserId,
        revoked ? new Date(now - HOUR) : null,
        revoked ? ownerId : null,
        revoked,
      ],
    );
    return { id: rows[0]!.id, token };
  };

  const invitationRow = async (id: string) => (await ctx.pool.query(`select * from user_invitations where id = $1`, [id])).rows[0] as Record<string, unknown>;
  const usersWithEmail = async (email: string): Promise<number> =>
    Number((await ctx.pool.query(`select count(*)::int as n from users where email = $1`, [email])).rows[0].n);
  const auditRows = async (action: string) =>
    (
      await ctx.pool.query<{ actor_id: string | null; actor_name: string | null; target_type: string; target_id: string | null; severity: string; outcome: string; metadata: Record<string, unknown> }>(
        `select actor_id, actor_name, target_type, target_id, severity, outcome, metadata from audit_events where action = $1 order by occurred_at, id`,
        [action],
      )
    ).rows;
  const listInvitations = async (): Promise<InvitationDto[]> => ((await owner.agent.get('/api/v1/members/invitations')).body as Page<InvitationDto>).items;

  /** Waits until `n` API connections are waiting on a lock (row lock or a unique-index check). */
  const waitForLockWaiters = async (observer: Client, n: number): Promise<number> => {
    const deadline = Date.now() + 15_000;
    let waiting = 0;
    while (Date.now() < deadline) {
      waiting = Number(
        (await observer.query(`select count(*)::int as n from pg_stat_activity where application_name = 'forgeops-api' and wait_event_type = 'Lock'`)).rows[0].n,
      );
      if (waiting >= n) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    return waiting;
  };

  const withClient = async <T>(fn: (client: Client) => Promise<T>): Promise<T> => {
    const client = new Client({ connectionString: inject('databaseUrl') });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.query('rollback').catch(() => undefined);
      await client.end();
    }
  };

  /** Makes AuditService.record throw for one action, passing every other action through to the real implementation. */
  const failAuditFor = (action: string) => {
    const audit = ctx.app.get(AuditService);
    const original = audit.record.bind(audit);
    return vi.spyOn(audit, 'record').mockImplementation(async (input: AuditRecordInput, tx) => {
      if (input.action === action) throw new Error(`injected audit failure for ${action}`);
      return original(input, tx);
    });
  };

  describe('preview', () => {
    it('returns the email, display name, role and expiry of a pending invitation, and changes nothing', async () => {
      const created = await invite('invitee@example.test', 'OPERATOR', 'Ivy Suggested');
      const before = await invitationRow(created.invitation.id);
      const res = await preview({ token: created.token });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({ email: 'invitee@example.test', displayName: 'Ivy Suggested', role: 'OPERATOR', expiresAt: created.invitation.expiresAt });
      expect(res.headers['set-cookie']?.toString() ?? '').not.toContain(SESSION_COOKIE);
      expect(await invitationRow(created.invitation.id)).toEqual(before);
      expect(await auditRows('member.invitation_rejected')).toHaveLength(0);
    });

    it('returns the same 400 INVITATION_INVALID for unknown, expired, revoked, superseded and accepted tokens', async () => {
      const cases = [
        { token: newToken() },
        await insertInvite('expired', 'expired@example.test'),
        await insertInvite('revoked', 'revoked@example.test'),
        await insertInvite('superseded', 'superseded@example.test'),
        await insertInvite('accepted', 'accepted@example.test'),
      ];
      for (const c of cases) {
        const res = await preview({ token: c.token });
        expect(res.status).toBe(400);
        const { requestId: _ignored, ...body } = res.body as Record<string, unknown>;
        expect(body).toEqual({ statusCode: 400, code: 'INVITATION_INVALID', message: INVALID_MESSAGE });
      }
    });

    it('returns 409 EMAIL_TAKEN when a user with the invited email already exists', async () => {
      const created = await invite('taken@example.test');
      await createUser(ctx.pool, { email: 'taken@example.test', role: 'OPERATOR' });
      const res = await preview({ token: created.token });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'EMAIL_TAKEN', message: EMAIL_TAKEN_MESSAGE });
      expect(JSON.stringify(res.body)).not.toContain(created.token);
    });

    it('rejects malformed tokens and extra fields with 400 VALIDATION_FAILED without echoing the value', async () => {
      const malformed = ['short', `${newToken()}x`, 'a'.repeat(42) + '!', 42, null];
      for (const token of malformed) {
        const res = await preview({ token });
        expect(res.status, JSON.stringify(token)).toBe(400);
        expect(res.body.code).toBe('VALIDATION_FAILED');
        if (typeof token === 'string') expect(JSON.stringify(res.body)).not.toContain(token);
      }
      const extra = await preview({ token: newToken(), email: 'x@example.test' });
      expect(extra.status).toBe(400);
      expect(extra.body.code).toBe('VALIDATION_FAILED');
    });

    it('requires the CSRF header', async () => {
      const created = await invite();
      const res = await anon.agent.post('/api/v1/auth/invitations/preview').send({ token: created.token });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('CSRF_INVALID');
    });
  });

  describe('accept', () => {
    it('creates the member with the invited email and role, consumes the invitation, audits both, and creates no session', async () => {
      const created = await invite('invitee@example.test', 'OPERATOR', 'Suggested Name');
      const res = await acceptToken(created.token, '  Ivy Invitee ');
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ email: 'invitee@example.test' });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['set-cookie']?.toString() ?? '').not.toContain(SESSION_COOKIE);

      const { rows: users } = await ctx.pool.query(`select id, email, display_name, role, active, password_hash from users where email = 'invitee@example.test'`);
      expect(users).toHaveLength(1);
      const user = users[0];
      expect(user).toMatchObject({ email: 'invitee@example.test', display_name: 'Ivy Invitee', role: 'OPERATOR', active: true });
      expect(user.password_hash).toMatch(/^\$argon2id\$/);
      expect(Number((await ctx.pool.query(`select count(*)::int as n from sessions where user_id = $1`, [user.id])).rows[0].n)).toBe(0);

      const row = await invitationRow(created.invitation.id);
      expect(row.accepted_at).toBeInstanceOf(Date);
      expect(row.accepted_user_id).toBe(user.id);
      expect(row.revoked_at).toBeNull();
      expect((await listInvitations()).find((i) => i.id === created.invitation.id)).toMatchObject({ status: 'ACCEPTED', blockedReason: null });

      const memberCreated = await auditRows('member.created');
      expect(memberCreated).toHaveLength(1);
      expect(memberCreated[0]).toMatchObject({ actor_id: user.id, actor_name: 'Ivy Invitee', target_type: 'user', target_id: user.id, severity: 'security', outcome: 'success' });
      expect(memberCreated[0]!.metadata).toEqual({ email: 'invitee@example.test', displayName: 'Ivy Invitee', role: 'OPERATOR', via: 'invitation' });
      const accepted = await auditRows('member.invitation_accepted');
      expect(accepted).toHaveLength(1);
      expect(accepted[0]).toMatchObject({ actor_id: user.id, target_type: 'invitation', target_id: created.invitation.id, severity: 'security', outcome: 'success' });
      expect(accepted[0]!.metadata).toEqual({ email: 'invitee@example.test', role: 'OPERATOR', invitationId: created.invitation.id });
      expect(await auditRows('member.invitation_rejected')).toHaveLength(0);

      // The new member signs in through the normal login endpoint.
      const session = await login(ctx.app, 'invitee@example.test', NEW_PASSWORD);
      expect(session.me.role).toBe('OPERATOR');
    });

    it('gives an Owner invitation the OWNER role', async () => {
      const created = await invite('second-owner@example.test', 'OWNER');
      expect((await acceptToken(created.token)).status).toBe(201);
      const session = await login(ctx.app, 'second-owner@example.test', NEW_PASSWORD);
      expect(session.me.role).toBe('OWNER');
    });

    it('never takes the email or role from the request body', async () => {
      const created = await invite('invitee@example.test', 'OPERATOR');
      for (const extra of [{ role: 'OWNER' }, { email: 'other@example.test' }]) {
        const res = await accept({ token: created.token, displayName: 'Ivy', password: NEW_PASSWORD, ...extra });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('VALIDATION_FAILED');
      }
      expect((await invitationRow(created.invitation.id)).accepted_at).toBeNull();
      expect(await usersWithEmail('other@example.test')).toBe(0);
    });

    it('rejects a weak password and an empty display name with 400 VALIDATION_FAILED and leaves the invitation pending', async () => {
      const created = await invite();
      for (const body of [
        { token: created.token, displayName: 'Ivy', password: 'short' },
        { token: created.token, displayName: '   ', password: NEW_PASSWORD },
      ]) {
        const res = await accept(body);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('VALIDATION_FAILED');
        expect(JSON.stringify(res.body)).not.toContain(created.token);
      }
      expect((await invitationRow(created.invitation.id)).accepted_at).toBeNull();
    });

    it('rejects unknown, expired, revoked, superseded and used tokens with the same INVITATION_INVALID before hashing the password, and audits the reason', async () => {
      const hash = vi.spyOn(ctx.app.get(PasswordService), 'hash');
      const unknownToken = newToken();
      const expired = await insertInvite('expired', 'expired@example.test');
      const revoked = await insertInvite('revoked', 'revoked@example.test');
      const superseded = await insertInvite('superseded', 'superseded@example.test');
      const used = await insertInvite('accepted', 'used@example.test');
      const cases = [
        { token: unknownToken, reason: 'unknown', invitationId: undefined },
        { token: expired.token, reason: 'expired', invitationId: expired.id },
        { token: revoked.token, reason: 'revoked', invitationId: revoked.id },
        { token: superseded.token, reason: 'revoked', invitationId: superseded.id },
        { token: used.token, reason: 'used', invitationId: used.id },
      ];
      const usersBefore = Number((await ctx.pool.query(`select count(*)::int as n from users`)).rows[0].n);
      for (const c of cases) {
        const res = await acceptToken(c.token);
        expect(res.status).toBe(400);
        const { requestId: _ignored, ...body } = res.body as Record<string, unknown>;
        expect(body).toEqual({ statusCode: 400, code: 'INVITATION_INVALID', message: INVALID_MESSAGE });
      }
      expect(hash).not.toHaveBeenCalled();
      expect(Number((await ctx.pool.query(`select count(*)::int as n from users`)).rows[0].n)).toBe(usersBefore);

      const rejected = await auditRows('member.invitation_rejected');
      expect(rejected).toHaveLength(cases.length);
      rejected.forEach((r, i) => {
        const c = cases[i]!;
        expect(r).toMatchObject({ actor_id: null, target_type: 'invitation', target_id: c.invitationId ?? null, severity: 'security', outcome: 'denied' });
        expect(r.metadata).toEqual(c.invitationId ? { reason: c.reason, invitationId: c.invitationId, role: 'OPERATOR' } : { reason: 'unknown' });
      });
      expect(await auditRows('member.created')).toHaveLength(0);
    });

    it('accepts once: a second accept of the same token is INVITATION_INVALID with reason used', async () => {
      const created = await invite();
      expect((await acceptToken(created.token)).status).toBe(201);
      const again = await acceptToken(created.token, 'Someone Else');
      expect(again.status).toBe(400);
      expect(again.body.code).toBe('INVITATION_INVALID');
      expect(await usersWithEmail('invitee@example.test')).toBe(1);
      expect((await auditRows('member.invitation_rejected')).map((r) => r.metadata.reason)).toEqual(['used']);
    });

    it('rejects an invitation that expires or is revoked between the pre-check and the transaction', async () => {
      for (const change of [
        `update user_invitations set created_at = now() - interval '10 hours', expires_at = now() - interval '1 second' where id = $1`,
        `update user_invitations set revoked_at = now(), revoked_by_user_id = invited_by_user_id, revoked_reason = 'owner_revoked' where id = $1`,
      ]) {
        await resetDatabase(ctx.pool);
        ownerId = (await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER', displayName: 'Olivia Owner' })).id;
        owner = await login(ctx.app, 'owner@example.test');
        const created = await invite();
        const passwords = ctx.app.get(PasswordService);
        const realHash = passwords.hash.bind(passwords);
        // Argon2id runs after the pre-check and before the transaction (§7 step 3): change the row exactly then.
        const spy = vi.spyOn(passwords, 'hash').mockImplementationOnce(async (password: string) => {
          await ctx.pool.query(change, [created.invitation.id]);
          return realHash(password);
        });
        const res = await acceptToken(created.token);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVITATION_INVALID');
        expect(await usersWithEmail('invitee@example.test')).toBe(0);
        expect((await invitationRow(created.invitation.id)).accepted_at).toBeNull();
        const reason = change.includes('expires_at') ? 'expired' : 'revoked';
        expect((await auditRows('member.invitation_rejected')).map((r) => r.metadata.reason)).toEqual([reason]);
        vi.restoreAllMocks();
      }
    });

    it('returns 409 EMAIL_TAKEN when the email already has a user, leaves the invitation pending and unchanged, and audits the rejection', async () => {
      const created = await invite('taken@example.test');
      const existing = await createUser(ctx.pool, { email: 'taken@example.test', role: 'OPERATOR' });
      const before = await invitationRow(created.invitation.id);
      const res = await acceptToken(created.token);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'EMAIL_TAKEN', message: EMAIL_TAKEN_MESSAGE });
      expect(await invitationRow(created.invitation.id)).toEqual(before);
      expect(await usersWithEmail('taken@example.test')).toBe(1);
      expect((await ctx.pool.query(`select id from users where email = 'taken@example.test'`)).rows[0].id).toBe(existing.id);
      expect(await auditRows('member.created')).toHaveLength(0);
      expect(await auditRows('member.invitation_accepted')).toHaveLength(0);
      const rejected = await auditRows('member.invitation_rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatchObject({ actor_id: null, target_id: created.invitation.id, outcome: 'denied', severity: 'security' });
      expect(rejected[0]!.metadata).toEqual({ reason: 'email_taken', invitationId: created.invitation.id, role: 'OPERATOR' });
      expect((await listInvitations()).find((i) => i.id === created.invitation.id)).toMatchObject({ status: 'PENDING', blockedReason: 'EMAIL_TAKEN' });
    });
  });

  describe('acceptance transaction: rollback guarantees', () => {
    /** Asserts that a failed acceptance left no trace: no user, invitation unchanged, no success audit, no rejection audit. */
    const expectNothingCommitted = async (invitationId: string, before: Record<string, unknown>) => {
      expect(await usersWithEmail('invitee@example.test')).toBe(0);
      expect(await invitationRow(invitationId)).toEqual(before);
      expect(await auditRows('member.created')).toHaveLength(0);
      expect(await auditRows('member.invitation_accepted')).toHaveLength(0);
      expect(await auditRows('member.invitation_rejected')).toHaveLength(0);
    };

    it('member creation failure (users insert fails) consumes nothing, and the invitation stays usable', async () => {
      const created = await invite();
      const before = await invitationRow(created.invitation.id);
      await ctx.pool.query(`create function test_fail_user_insert() returns trigger language plpgsql as $$
        begin raise exception 'injected users insert failure'; end $$`);
      await ctx.pool.query(`create trigger test_fail_user_insert before insert on users for each row execute function test_fail_user_insert()`);
      try {
        const res = await acceptToken(created.token);
        expect(res.status).toBe(500);
        expect(res.body.code).toBe('INTERNAL_ERROR');
      } finally {
        await ctx.pool.query(`drop trigger test_fail_user_insert on users; drop function test_fail_user_insert()`);
      }
      await expectNothingCommitted(created.invitation.id, before);
      expect((await acceptToken(created.token)).status).toBe(201);
    });

    it('a failure after the user insert (member.created audit fails) rolls back the user and consumes nothing', async () => {
      const created = await invite();
      const before = await invitationRow(created.invitation.id);
      failAuditFor('member.created');
      const res = await acceptToken(created.token);
      expect(res.status).toBe(500);
      await expectNothingCommitted(created.invitation.id, before);
      vi.restoreAllMocks();
      expect((await acceptToken(created.token)).status).toBe(201);
    });

    it('a failure in the consume step rolls back the user', async () => {
      const created = await invite();
      const before = await invitationRow(created.invitation.id);
      await ctx.pool.query(`create function test_fail_consume() returns trigger language plpgsql as $$
        begin if new.accepted_at is not null then raise exception 'injected consume failure'; end if; return new; end $$`);
      await ctx.pool.query(`create trigger test_fail_consume before update on user_invitations for each row execute function test_fail_consume()`);
      try {
        const res = await acceptToken(created.token);
        expect(res.status).toBe(500);
      } finally {
        await ctx.pool.query(`drop trigger test_fail_consume on user_invitations; drop function test_fail_consume()`);
      }
      await expectNothingCommitted(created.invitation.id, before);
      expect((await acceptToken(created.token)).status).toBe(201);
    });

    it('an audit failure for member.invitation_accepted rolls back the user and the consumption', async () => {
      const created = await invite();
      const before = await invitationRow(created.invitation.id);
      failAuditFor('member.invitation_accepted');
      const res = await acceptToken(created.token);
      expect(res.status).toBe(500);
      await expectNothingCommitted(created.invitation.id, before);
      vi.restoreAllMocks();
      expect((await acceptToken(created.token)).status).toBe(201);
      expect(await auditRows('member.invitation_accepted')).toHaveLength(1);
    });

    it('an email taken while the acceptance runs (users.email unique violation) rolls back, and the rejection is audited after the rollback', async () => {
      const created = await invite('race@example.test');
      const before = await invitationRow(created.invitation.id);
      await withClient(async (direct) => {
        // A direct creation of the same email, not yet committed: the acceptance's in-transaction check cannot see it,
        // so its insert waits on the unique index and then fails with a unique violation when this commits.
        await direct.query('begin');
        await direct.query(`insert into users (email, display_name, password_hash, role, workspace_id) values ('race@example.test', 'Direct', 'x', 'OPERATOR', $1)`, [TEST_WORKSPACE_ID]);
        const pending = acceptToken(created.token).then((r) => r);
        expect(await waitForLockWaiters(direct, 1)).toBe(1);
        await direct.query('commit');
        const res = await pending;
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ code: 'EMAIL_TAKEN', message: EMAIL_TAKEN_MESSAGE });
      });
      expect(await usersWithEmail('race@example.test')).toBe(1);
      expect(await invitationRow(created.invitation.id)).toEqual(before);
      expect(await auditRows('member.created')).toHaveLength(0);
      expect(await auditRows('member.invitation_accepted')).toHaveLength(0);
      // Written outside the failed transaction, so the rollback did not erase it.
      const rejected = await auditRows('member.invitation_rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.metadata).toEqual({ reason: 'email_taken', invitationId: created.invitation.id, role: 'OPERATOR' });
    });

    it('returns 503 and changes nothing when the invitation row stays locked past the lock timeout', async () => {
      const created = await invite();
      const before = await invitationRow(created.invitation.id);
      await withClient(async (holder) => {
        await holder.query('begin');
        await holder.query(`select id from user_invitations where id = $1 for update`, [created.invitation.id]);
        const res = await acceptToken(created.token);
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('INVITATION_BUSY');
      });
      await expectNothingCommitted(created.invitation.id, before);
    });
  });

  describe('concurrency', () => {
    it('two simultaneous accepts of the same token create exactly one user', async () => {
      const created = await invite();
      const responses = await Promise.all([acceptToken(created.token, 'First'), acceptToken(created.token, 'Second')]);
      expect(responses.map((r) => r.status).sort()).toEqual([201, 400]);
      expect(responses.find((r) => r.status === 400)!.body.code).toBe('INVITATION_INVALID');
      expect(await usersWithEmail('invitee@example.test')).toBe(1);
      expect(await auditRows('member.invitation_accepted')).toHaveLength(1);
      expect(await auditRows('member.created')).toHaveLength(1);
    });

    it('two accepts queued on the invitation row lock give exactly one success; the loser sees the consumed row', async () => {
      const created = await invite();
      let responses: Awaited<ReturnType<typeof acceptToken>>[] = [];
      await withClient(async (holder) => {
        await holder.query('begin');
        await holder.query(`select id from user_invitations where id = $1 for update`, [created.invitation.id]);
        const pending = [acceptToken(created.token, 'First').then((r) => r), acceptToken(created.token, 'Second').then((r) => r)];
        expect(await waitForLockWaiters(holder, 2)).toBe(2);
        // Both passed the pre-check and are waiting inside the transaction; nothing is written yet.
        expect(await usersWithEmail('invitee@example.test')).toBe(0);
        await holder.query('commit');
        responses = await Promise.all(pending);
      });
      expect(responses.map((r) => r.status).sort()).toEqual([201, 400]);
      expect(await usersWithEmail('invitee@example.test')).toBe(1);
      const row = await invitationRow(created.invitation.id);
      expect(row.accepted_user_id).toBe((await ctx.pool.query(`select id from users where email = 'invitee@example.test'`)).rows[0].id);
      expect((await auditRows('member.invitation_rejected')).map((r) => r.metadata.reason)).toEqual(['used']);
    });

    it('accept and revoke at the same time: exactly one wins', async () => {
      const created = await invite();
      const [acc, rev] = await Promise.all([
        acceptToken(created.token),
        owner.agent.post(`/api/v1/members/invitations/${created.invitation.id}/revoke`).set(CSRF_HEADER, owner.csrf),
      ]);
      const row = await invitationRow(created.invitation.id);
      if (acc.status === 201) {
        expect(rev.status).toBe(409);
        expect(rev.body.code).toBe('INVITATION_NOT_PENDING');
        expect(row.accepted_at).not.toBeNull();
        expect(row.revoked_at).toBeNull();
        expect(await usersWithEmail('invitee@example.test')).toBe(1);
      } else {
        expect(acc.status).toBe(400);
        expect(rev.status).toBe(200);
        expect(row.revoked_at).not.toBeNull();
        expect(row.accepted_at).toBeNull();
        expect(await usersWithEmail('invitee@example.test')).toBe(0);
      }
    });
  });

  describe('token secrecy', () => {
    it('keeps the raw token and its hash out of every preview and accept response, every audit event and every other table', async () => {
      const created = await invite('secret@example.test');
      const taken = await invite('taken-secret@example.test');
      await createUser(ctx.pool, { email: 'taken-secret@example.test', role: 'OPERATOR' });
      const responses = [
        await preview({ token: created.token }),
        await preview({ token: taken.token }),
        await acceptToken(taken.token),
        await acceptToken(created.token),
        await acceptToken(created.token),
        await preview({ token: created.token }),
      ];
      expect(responses.map((r) => r.status)).toEqual([200, 409, 409, 201, 400, 400]);
      const secrets = [created.token, sha256(created.token), taken.token, sha256(taken.token)];
      for (const res of responses) {
        const text = JSON.stringify({ body: res.body, headers: res.headers });
        for (const secret of secrets) expect(text).not.toContain(secret);
      }

      const { rows: tables } = await ctx.pool.query<{ tablename: string }>(`select tablename from pg_tables where schemaname = 'public'`);
      for (const { tablename } of tables) {
        const { rows } = await ctx.pool.query<{ j: string }>(`select row_to_json(t)::text as j from "${tablename}" t`);
        const dump = rows.map((r) => r.j).join('\n');
        expect(dump, tablename).not.toContain(created.token);
        expect(dump, tablename).not.toContain(taken.token);
        if (tablename !== 'user_invitations') {
          expect(dump, tablename).not.toContain(sha256(created.token));
          expect(dump, tablename).not.toContain(sha256(taken.token));
        }
      }
      const { rows: audit } = await ctx.pool.query<{ j: string }>(`select row_to_json(a)::text as j from audit_events a where action like 'member.%'`);
      for (const r of audit) expect(r.j).not.toMatch(/"token|hash/i);
    });
  });
});
