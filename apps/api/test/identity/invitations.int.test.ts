import { createHash } from 'node:crypto';
import { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { CSRF_HEADER, invitationDtoSchema, type CreateInvitationResponse, type InvitationDto, type Page } from '@forgeops/contracts';
import { INVITATION_CREATE_LOCK_KEY } from '../../src/modules/identity/invitations.service';
import { anonymous, createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';

const HOUR = 3_600_000;
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * ADR-026 Phase 2: Owner-side invitation management (create, list, revoke) against PostgreSQL 16, including the
 * pending-cap locking protocol of §8.1 under concurrent requests.
 */
describe('ADR-026 — Owner invitation management', () => {
  let ctx: TestContext;
  let ownerId: string;
  let owner: Session;
  let seq = 0;

  beforeAll(async () => {
    ctx = await startTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.pool);
    ownerId = (await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER', displayName: 'Olivia Owner' })).id;
    await createUser(ctx.pool, { email: 'op@example.test', role: 'OPERATOR', displayName: 'Oscar Operator' });
    owner = await login(ctx.app, 'owner@example.test');
  });

  const invite = (s: Session, body: Record<string, unknown>) => s.agent.post('/api/v1/members/invitations').set(CSRF_HEADER, s.csrf).send(body);
  const revoke = (s: Session, id: string) => s.agent.post(`/api/v1/members/invitations/${id}/revoke`).set(CSRF_HEADER, s.csrf);
  const list = async (qs = ''): Promise<Page<InvitationDto>> => {
    const res = await owner.agent.get(`/api/v1/members/invitations${qs}`);
    expect(res.status).toBe(200);
    return res.body as Page<InvitationDto>;
  };

  const auditRows = async (action: string) =>
    (
      await ctx.pool.query<{ actor_id: string | null; actor_name: string | null; target_id: string; severity: string; outcome: string; metadata: Record<string, unknown> }>(
        `select actor_id, actor_name, target_id, severity, outcome, metadata from audit_events where action = $1 order by occurred_at, id`,
        [action],
      )
    ).rows;
  const invitationRow = async (id: string) =>
    (await ctx.pool.query(`select * from user_invitations where id = $1`, [id])).rows[0] as Record<string, unknown> | undefined;
  const invitationCount = async (): Promise<number> => Number((await ctx.pool.query(`select count(*)::int as n from user_invitations`)).rows[0].n);
  const pendingCount = async (): Promise<number> =>
    Number(
      (await ctx.pool.query(`select count(*)::int as n from user_invitations where accepted_at is null and revoked_at is null and expires_at > now()`)).rows[0].n,
    );

  interface Fixture {
    email?: string;
    role?: 'OWNER' | 'OPERATOR';
    expiresInMs?: number;
    acceptedUserId?: string;
    revoked?: 'owner_revoked' | 'superseded';
  }

  /** Inserts an invitation directly with SQL (test fixture). Expired rows are created and expired in the past. */
  const insertInvite = async (f: Fixture = {}): Promise<string> => {
    seq += 1;
    const expiresIn = f.expiresInMs ?? 72 * HOUR;
    const created = new Date(Date.now() - (expiresIn > 0 ? 0 : 100 * HOUR));
    const expires = new Date(Date.now() + expiresIn);
    const { rows } = await ctx.pool.query<{ id: string }>(
      `insert into user_invitations (email, role, token_hash, invited_by_user_id, created_at, expires_at,
         accepted_at, accepted_user_id, revoked_at, revoked_by_user_id, revoked_reason, workspace_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, (select workspace_id from users where id = $4)) returning id`,
      [
        f.email ?? `fixture${seq}@example.test`,
        f.role ?? 'OPERATOR',
        sha256(`fixture-token-${seq}-${Math.random()}`),
        ownerId,
        created,
        expires,
        f.acceptedUserId ? new Date(created.getTime() + 1000) : null,
        f.acceptedUserId ?? null,
        f.revoked ? new Date(created.getTime() + 1000) : null,
        f.revoked ? ownerId : null,
        f.revoked ?? null,
      ],
    );
    return rows[0]!.id;
  };

  /** Inserts `n` PENDING invitations in one statement. */
  const insertPending = async (n: number): Promise<void> => {
    await ctx.pool.query(
      `insert into user_invitations (email, role, token_hash, invited_by_user_id, expires_at, workspace_id)
       select 'bulk' || g || '@example.test', 'OPERATOR', md5(random()::text || g) || md5(g::text), $1, now() + interval '72 hours',
         (select workspace_id from users where id = $1)
       from generate_series(1, $2::int) g`,
      [ownerId, n],
    );
  };

  describe('access control', () => {
    it('rejects an Operator with 403 on create, list and revoke, and writes nothing', async () => {
      const id = await insertInvite();
      const op = await login(ctx.app, 'op@example.test');
      const responses = await Promise.all([
        invite(op, { email: 'x@example.test', role: 'OPERATOR' }),
        op.agent.get('/api/v1/members/invitations'),
        revoke(op, id),
      ]);
      for (const res of responses) {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('FORBIDDEN');
      }
      expect(await invitationCount()).toBe(1);
      expect((await invitationRow(id))!.revoked_at).toBeNull();
      expect(await auditRows('member.invitation_created')).toHaveLength(0);
      expect(await auditRows('member.invitation_revoked')).toHaveLength(0);
    });

    it('rejects anonymous requests with 401', async () => {
      const id = await insertInvite();
      const anon = await anonymous(ctx.app);
      expect((await request(ctx.app.getHttpServer()).get('/api/v1/members/invitations')).status).toBe(401);
      expect((await anon.agent.post('/api/v1/members/invitations').set(CSRF_HEADER, anon.csrf).send({ email: 'x@example.test', role: 'OPERATOR' })).status).toBe(401);
      expect((await anon.agent.post(`/api/v1/members/invitations/${id}/revoke`).set(CSRF_HEADER, anon.csrf)).status).toBe(401);
      expect(await invitationCount()).toBe(1);
    });

    it('rejects create and revoke without the CSRF header', async () => {
      const id = await insertInvite();
      const create = await owner.agent.post('/api/v1/members/invitations').send({ email: 'x@example.test', role: 'OPERATOR' });
      const rev = await owner.agent.post(`/api/v1/members/invitations/${id}/revoke`);
      expect([create.status, rev.status]).toEqual([403, 403]);
      expect([create.body.code, rev.body.code]).toEqual(['CSRF_INVALID', 'CSRF_INVALID']);
      expect(await invitationCount()).toBe(1);
      expect((await invitationRow(id))!.revoked_at).toBeNull();
    });
  });

  describe('create', () => {
    it('creates a pending invitation, returns the raw token once and stores only its SHA-256 hash', async () => {
      const res = await invite(owner, { email: '  New.Person@Example.TEST ', role: 'OPERATOR', displayName: ' Nia New ' });
      expect(res.status).toBe(201);
      expect(res.headers['cache-control']).toBe('no-store');
      const body = res.body as CreateInvitationResponse;
      expect(Object.keys(body).sort()).toEqual(['invitation', 'token']);
      expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(body.token, 'base64url')).toHaveLength(32);
      expect(invitationDtoSchema.parse(body.invitation)).toEqual(body.invitation);
      expect(body.invitation).toMatchObject({
        email: 'new.person@example.test',
        displayName: 'Nia New',
        role: 'OPERATOR',
        status: 'PENDING',
        blockedReason: null,
        invitedBy: { id: ownerId, displayName: 'Olivia Owner' },
        acceptedAt: null,
        revokedAt: null,
      });

      const row = (await invitationRow(body.invitation.id))!;
      expect(row.email).toBe('new.person@example.test');
      expect(row.token_hash).toBe(sha256(body.token));
      expect(row.invited_by_user_id).toBe(ownerId);
      // created_at and expires_at come from the database clock: exactly the default 72 hours apart.
      expect((row.expires_at as Date).getTime() - (row.created_at as Date).getTime()).toBe(72 * HOUR);
      expect(new Date(body.invitation.expiresAt).getTime()).toBe((row.expires_at as Date).getTime());

      const [event] = await auditRows('member.invitation_created');
      expect(event).toEqual({
        actor_id: ownerId,
        actor_name: 'Olivia Owner',
        target_id: body.invitation.id,
        severity: 'security',
        outcome: 'success',
        metadata: { email: 'new.person@example.test', role: 'OPERATOR', expiresAt: body.invitation.expiresAt, invitationId: body.invitation.id },
      });
    });

    it('allows inviting an Owner (audited as security) and leaves displayName null when omitted', async () => {
      const res = await invite(owner, { email: 'second-owner@example.test', role: 'OWNER' });
      expect(res.status).toBe(201);
      expect(res.body.invitation).toMatchObject({ role: 'OWNER', displayName: null, status: 'PENDING' });
      const [event] = await auditRows('member.invitation_created');
      expect(event).toMatchObject({ severity: 'security', metadata: { role: 'OWNER' } });
    });

    it('issues a different token for every invitation', async () => {
      const a = (await invite(owner, { email: 'a@example.test', role: 'OPERATOR' })).body as CreateInvitationResponse;
      const b = (await invite(owner, { email: 'b@example.test', role: 'OPERATOR' })).body as CreateInvitationResponse;
      expect(a.token).not.toBe(b.token);
    });

    it('rejects invalid bodies with 400 and writes nothing', async () => {
      for (const body of [
        { email: 'not-an-email', role: 'OPERATOR' },
        { email: 'x@example.test', role: 'ADMIN' },
        { email: 'x@example.test' },
        { email: 'x@example.test', role: 'OPERATOR', displayName: '' },
        { email: 'x@example.test', role: 'OPERATOR', token: 'chosen-by-client' },
        { email: 'ü@example.test', role: 'OPERATOR' },
      ]) {
        const res = await invite(owner, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.body.code).toBe('VALIDATION_FAILED');
      }
      expect(await invitationCount()).toBe(0);
      expect(await auditRows('member.invitation_created')).toHaveLength(0);
    });

    it('returns 409 EMAIL_TAKEN for an existing user, active or deactivated, and changes nothing', async () => {
      await createUser(ctx.pool, { email: 'gone@example.test', role: 'OPERATOR', active: false });
      // An open invitation for a taken email (user created after the invite) must not be superseded by the refused request.
      const openId = await insertInvite({ email: 'op@example.test' });
      const before = await invitationRow(openId);
      for (const email of ['op@example.test', 'OP@Example.test', 'gone@example.test', 'owner@example.test']) {
        const res = await invite(owner, { email, role: 'OPERATOR' });
        expect(res.status, email).toBe(409);
        expect(res.body.code).toBe('EMAIL_TAKEN');
        expect(JSON.stringify(res.body)).not.toMatch(/token/i);
      }
      expect(await invitationCount()).toBe(1);
      expect(await invitationRow(openId)).toEqual(before);
      expect(await auditRows('member.invitation_created')).toHaveLength(0);
      expect(await auditRows('member.invitation_revoked')).toHaveLength(0);
    });
  });

  describe('superseding', () => {
    it('supersedes the open pending invitation for the same email, in the same request', async () => {
      const first = (await invite(owner, { email: 'dup@example.test', role: 'OPERATOR' })).body as CreateInvitationResponse;
      const res = await invite(owner, { email: 'DUP@example.test', role: 'OWNER' });
      expect(res.status).toBe(201);
      const second = res.body as CreateInvitationResponse;

      const old = (await invitationRow(first.invitation.id))!;
      expect(old.revoked_reason).toBe('superseded');
      expect(old.revoked_by_user_id).toBe(ownerId);
      expect(old.revoked_at).not.toBeNull();
      const open = await ctx.pool.query(`select id from user_invitations where email = 'dup@example.test' and accepted_at is null and revoked_at is null`);
      expect(open.rows.map((r) => r.id)).toEqual([second.invitation.id]);

      const byId = new Map((await list()).items.map((i) => [i.id, i]));
      expect(byId.get(first.invitation.id)!.status).toBe('REVOKED');
      expect(byId.get(second.invitation.id)!).toMatchObject({ status: 'PENDING', role: 'OWNER' });

      const revoked = await auditRows('member.invitation_revoked');
      expect(revoked).toEqual([
        {
          actor_id: ownerId,
          actor_name: 'Olivia Owner',
          target_id: first.invitation.id,
          severity: 'security',
          outcome: 'success',
          metadata: { email: 'dup@example.test', role: 'OPERATOR', reason: 'superseded', invitationId: first.invitation.id },
        },
      ]);
      expect(await auditRows('member.invitation_created')).toHaveLength(2);
    });

    it('supersedes an expired open invitation, which stays EXPIRED', async () => {
      const expiredId = await insertInvite({ email: 'late@example.test', expiresInMs: -HOUR });
      const res = await invite(owner, { email: 'late@example.test', role: 'OPERATOR' });
      expect(res.status).toBe(201);
      const old = (await invitationRow(expiredId))!;
      expect(old.revoked_reason).toBe('superseded');
      const byId = new Map((await list()).items.map((i) => [i.id, i]));
      expect(byId.get(expiredId)!.status).toBe('EXPIRED');
      expect(byId.get(res.body.invitation.id)!.status).toBe('PENDING');
      expect((await auditRows('member.invitation_revoked'))[0]!.metadata).toMatchObject({ reason: 'superseded', invitationId: expiredId });
    });

    it('does not touch terminal invitations for the same email', async () => {
      const revokedId = await insertInvite({ email: 'again@example.test', revoked: 'owner_revoked' });
      const before = await invitationRow(revokedId);
      expect((await invite(owner, { email: 'again@example.test', role: 'OPERATOR' })).status).toBe(201);
      expect(await invitationRow(revokedId)).toEqual(before);
      expect(await auditRows('member.invitation_revoked')).toHaveLength(0);
    });
  });

  describe('pending cap (ADR-026 §8.1)', () => {
    it('refuses the 51st pending invitation with 409 INVITATION_LIMIT and inserts nothing', async () => {
      await insertPending(50);
      const res = await invite(owner, { email: 'one-too-many@example.test', role: 'OPERATOR' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVITATION_LIMIT');
      expect(await invitationCount()).toBe(50);
      expect(await auditRows('member.invitation_created')).toHaveLength(0);
    });

    it('does not count expired, revoked or accepted invitations', async () => {
      await insertPending(49);
      await insertInvite({ expiresInMs: -HOUR });
      await insertInvite({ revoked: 'owner_revoked' });
      const accepted = await createUser(ctx.pool, { email: 'accepted@example.test', role: 'OPERATOR' });
      await insertInvite({ email: 'accepted@example.test', acceptedUserId: accepted.id });
      expect((await invite(owner, { email: 'fiftieth@example.test', role: 'OPERATOR' })).status).toBe(201);
      expect(await pendingCount()).toBe(50);
      expect((await invite(owner, { email: 'fifty-first@example.test', role: 'OPERATOR' })).body.code).toBe('INVITATION_LIMIT');
    });

    it('allows re-inviting a pending email at 50 pending: the supersede does not raise the count', async () => {
      await insertPending(49);
      const first = (await invite(owner, { email: 'resend@example.test', role: 'OPERATOR' })).body as CreateInvitationResponse;
      expect(await pendingCount()).toBe(50);
      const res = await invite(owner, { email: 'resend@example.test', role: 'OPERATOR' });
      expect(res.status).toBe(201);
      expect(await pendingCount()).toBe(50);
      expect((await invitationRow(first.invitation.id))!.revoked_reason).toBe('superseded');
    });

    it('rolls back the supersede when the cap is reached: no row, no audit, the old invitation unchanged', async () => {
      await insertPending(50);
      // Superseding an expired row does not free a pending slot, so this request supersedes and then hits the cap.
      const expiredId = await insertInvite({ email: 'stale@example.test', expiresInMs: -HOUR });
      const before = await invitationRow(expiredId);
      const auditBefore = Number((await ctx.pool.query(`select count(*)::int as n from audit_events`)).rows[0].n);

      const res = await invite(owner, { email: 'stale@example.test', role: 'OPERATOR' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVITATION_LIMIT');
      expect(await invitationRow(expiredId)).toEqual(before);
      expect(await invitationCount()).toBe(51);
      expect(Number((await ctx.pool.query(`select count(*)::int as n from audit_events`)).rows[0].n)).toBe(auditBefore);
      expect(await auditRows('member.invitation_revoked')).toHaveLength(0);
      expect(await auditRows('member.invitation_created')).toHaveLength(0);
    });

    it('with 49 pending, concurrent creates give exactly one success', async () => {
      await insertPending(49);
      const responses = await Promise.all(
        Array.from({ length: 6 }, (_, i) => invite(owner, { email: `race${i}@example.test`, role: 'OPERATOR' })),
      );
      const statuses = responses.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 409, 409, 409, 409, 409]);
      for (const r of responses.filter((x) => x.status === 409)) expect(r.body.code).toBe('INVITATION_LIMIT');
      expect(await pendingCount()).toBe(50);
      expect(await invitationCount()).toBe(50);
      expect(await auditRows('member.invitation_created')).toHaveLength(1);
    });

    it('with 49 pending, two creates queued on the advisory lock at the same moment give exactly one success', async () => {
      await insertPending(49);
      // Hold the creation lock on a separate connection so both requests are provably waiting before either counts.
      const holder = new Client({ connectionString: inject('databaseUrl') });
      await holder.connect();
      try {
        await holder.query('begin');
        await holder.query(`select pg_advisory_xact_lock(${INVITATION_CREATE_LOCK_KEY.toString()}::bigint)`);
        const pendingRequests = [
          invite(owner, { email: 'queued-a@example.test', role: 'OPERATOR' }).then((r) => r),
          invite(owner, { email: 'queued-b@example.test', role: 'OPERATOR' }).then((r) => r),
        ];
        const deadline = Date.now() + 15_000;
        let waiting = 0;
        while (Date.now() < deadline) {
          waiting = Number(
            (await holder.query(`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`)).rows[0].n,
          );
          if (waiting === 2) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(waiting).toBe(2);
        // Nothing was written while both waited: the lock is taken before any other statement.
        expect(await pendingCount()).toBe(49);
        await holder.query('commit');
        const responses = await Promise.all(pendingRequests);
        expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
        expect(responses.find((r) => r.status === 409)!.body.code).toBe('INVITATION_LIMIT');
      } finally {
        await holder.query('rollback').catch(() => undefined);
        await holder.end();
      }
      expect(await pendingCount()).toBe(50);
      expect(await auditRows('member.invitation_created')).toHaveLength(1);
    });

    it('honours a configured INVITATION_MAX_PENDING', async () => {
      const small = await startTestApp({ INVITATION_MAX_PENDING: '2', INVITATION_TTL_HOURS: '1' });
      try {
        const s = await login(small.app, 'owner@example.test');
        const a = await invite(s, { email: 'c1@example.test', role: 'OPERATOR' });
        const b = await invite(s, { email: 'c2@example.test', role: 'OPERATOR' });
        const c = await invite(s, { email: 'c3@example.test', role: 'OPERATOR' });
        expect([a.status, b.status, c.status]).toEqual([201, 201, 409]);
        const row = (await invitationRow(a.body.invitation.id))!;
        expect((row.expires_at as Date).getTime() - (row.created_at as Date).getTime()).toBe(HOUR);
      } finally {
        await small.close();
      }
    });
  });

  describe('list', () => {
    it('lists newest first with paging, derived status and the inviter, never a token or hash', async () => {
      const created = (await invite(owner, { email: 'listed@example.test', role: 'OPERATOR' })).body as CreateInvitationResponse;
      const expiredId = await insertInvite({ expiresInMs: -HOUR });
      const revokedId = await insertInvite({ revoked: 'owner_revoked' });
      const acceptedUser = await createUser(ctx.pool, { email: 'joined@example.test', role: 'OPERATOR' });
      const acceptedId = await insertInvite({ email: 'joined@example.test', acceptedUserId: acceptedUser.id });

      const all = await list('?pageSize=100');
      expect(all.total).toBe(4);
      for (const item of all.items) expect(invitationDtoSchema.parse(item)).toEqual(item);
      const status = Object.fromEntries(all.items.map((i) => [i.id, i.status]));
      expect(status).toEqual({ [created.invitation.id]: 'PENDING', [expiredId]: 'EXPIRED', [revokedId]: 'REVOKED', [acceptedId]: 'ACCEPTED' });
      const times = all.items.map((i) => new Date(i.createdAt).getTime());
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      expect(all.items.every((i) => i.invitedBy.id === ownerId && i.invitedBy.displayName === 'Olivia Owner')).toBe(true);

      const text = JSON.stringify(all);
      expect(text).not.toContain(created.token);
      expect(text).not.toContain(sha256(created.token));
      expect(text).not.toMatch(/tokenHash|token_hash|"token"/);

      const page2 = await list('?page=2&pageSize=3');
      expect(page2).toMatchObject({ total: 4, page: 2, pageSize: 3 });
      expect(page2.items).toHaveLength(1);
    });

    it('filters by derived status', async () => {
      const pendingId = (await invite(owner, { email: 'p@example.test', role: 'OPERATOR' })).body.invitation.id as string;
      const expiredId = await insertInvite({ expiresInMs: -HOUR });
      // Superseded while expired → EXPIRED, not REVOKED.
      const expiredSupersededId = await insertInvite({ expiresInMs: -HOUR, revoked: 'superseded' });
      await ctx.pool.query(`update user_invitations set revoked_at = expires_at + interval '1 minute' where id = $1`, [expiredSupersededId]);
      const revokedId = await insertInvite({ revoked: 'owner_revoked' });

      expect((await list('?status=PENDING')).items.map((i) => i.id)).toEqual([pendingId]);
      expect((await list('?status=EXPIRED')).items.map((i) => i.id).sort()).toEqual([expiredId, expiredSupersededId].sort());
      expect((await list('?status=REVOKED')).items.map((i) => i.id)).toEqual([revokedId]);
      expect((await list('?status=ACCEPTED')).total).toBe(0);
      for (const qs of ['?status=pending', '?status=OPEN', '?page=0', '?pageSize=101']) {
        const res = await owner.agent.get(`/api/v1/members/invitations${qs}`);
        expect(res.status, qs).toBe(400);
        expect(res.body.code).toBe('VALIDATION_FAILED');
      }
    });

    it('computes blockedReason EMAIL_TAKEN for a pending invitation whose email now has a user, and only then', async () => {
      const blocked = (await invite(owner, { email: 'later@example.test', role: 'OPERATOR' })).body as CreateInvitationResponse;
      const fine = (await invite(owner, { email: 'fine@example.test', role: 'OPERATOR' })).body as CreateInvitationResponse;
      const revokedTakenId = await insertInvite({ email: 'taken-revoked@example.test', revoked: 'owner_revoked' });
      expect((await list()).items.every((i) => i.blockedReason === null)).toBe(true);

      // A user with the email is created meanwhile (direct creation, deactivated users count too).
      await createUser(ctx.pool, { email: 'later@example.test', role: 'OPERATOR', active: false });
      await createUser(ctx.pool, { email: 'taken-revoked@example.test', role: 'OPERATOR' });
      const byId = new Map((await list()).items.map((i) => [i.id, i]));
      expect(byId.get(blocked.invitation.id)).toMatchObject({ status: 'PENDING', blockedReason: 'EMAIL_TAKEN' });
      expect(byId.get(fine.invitation.id)!.blockedReason).toBeNull();
      expect(byId.get(revokedTakenId)).toMatchObject({ status: 'REVOKED', blockedReason: null });
      // Computed when read, never stored: the invitation row did not change.
      expect((await invitationRow(blocked.invitation.id))!.revoked_at).toBeNull();
    });
  });

  describe('revoke', () => {
    it('revokes a pending invitation and audits it', async () => {
      const created = (await invite(owner, { email: 'bye@example.test', role: 'OWNER' })).body as CreateInvitationResponse;
      const res = await revoke(owner, created.invitation.id);
      expect(res.status).toBe(200);
      expect(invitationDtoSchema.parse(res.body)).toEqual(res.body);
      expect(res.body).toMatchObject({ id: created.invitation.id, status: 'REVOKED', blockedReason: null });
      expect(res.body.revokedAt).not.toBeNull();
      expect(JSON.stringify(res.body)).not.toContain(created.token);

      const row = (await invitationRow(created.invitation.id))!;
      expect(row.revoked_by_user_id).toBe(ownerId);
      expect(row.revoked_reason).toBe('owner_revoked');
      expect(await auditRows('member.invitation_revoked')).toEqual([
        {
          actor_id: ownerId,
          actor_name: 'Olivia Owner',
          target_id: created.invitation.id,
          severity: 'security',
          outcome: 'success',
          metadata: { email: 'bye@example.test', role: 'OWNER', reason: 'owner_revoked', invitationId: created.invitation.id },
        },
      ]);
      // The email is free for a new invitation; no supersede is needed.
      expect((await invite(owner, { email: 'bye@example.test', role: 'OWNER' })).status).toBe(201);
      expect(await auditRows('member.invitation_revoked')).toHaveLength(1);
    });

    it('is idempotent for an already revoked invitation: 200, nothing written', async () => {
      const id = (await invite(owner, { email: 'twice@example.test', role: 'OPERATOR' })).body.invitation.id as string;
      const first = await revoke(owner, id);
      const before = await invitationRow(id);
      const second = await revoke(owner, id);
      expect(second.status).toBe(200);
      expect(second.body).toEqual(first.body);
      expect(await invitationRow(id)).toEqual(before);
      expect(await auditRows('member.invitation_revoked')).toHaveLength(1);
    });

    it('treats a superseded pending invitation as REVOKED (200, unchanged)', async () => {
      const oldId = (await invite(owner, { email: 'sup@example.test', role: 'OPERATOR' })).body.invitation.id as string;
      await invite(owner, { email: 'sup@example.test', role: 'OPERATOR' });
      const before = await invitationRow(oldId);
      const res = await revoke(owner, oldId);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('REVOKED');
      expect(await invitationRow(oldId)).toEqual(before);
    });

    it('returns 409 INVITATION_NOT_PENDING for ACCEPTED and EXPIRED invitations and changes nothing', async () => {
      const user = await createUser(ctx.pool, { email: 'accepted@example.test', role: 'OPERATOR' });
      const acceptedId = await insertInvite({ email: 'accepted@example.test', acceptedUserId: user.id });
      const expiredId = await insertInvite({ expiresInMs: -HOUR });
      const expiredSupersededId = await insertInvite({ expiresInMs: -HOUR, revoked: 'superseded' });
      await ctx.pool.query(`update user_invitations set revoked_at = expires_at + interval '1 minute' where id = $1`, [expiredSupersededId]);

      for (const [id, status] of [
        [acceptedId, 'ACCEPTED'],
        [expiredId, 'EXPIRED'],
        [expiredSupersededId, 'EXPIRED'],
      ] as const) {
        const before = await invitationRow(id);
        const res = await revoke(owner, id);
        expect(res.status, status).toBe(409);
        expect(res.body.code).toBe('INVITATION_NOT_PENDING');
        expect(res.body.details).toEqual({ status });
        expect(await invitationRow(id)).toEqual(before);
      }
      expect(await auditRows('member.invitation_revoked')).toHaveLength(0);
    });

    it('returns 404 for malformed and unknown ids', async () => {
      for (const id of ['not-a-uuid', UNKNOWN_ID]) {
        const res = await revoke(owner, id);
        expect(res.status, id).toBe(404);
        expect(res.body.code).toBe('NOT_FOUND');
      }
    });

    it('serialises concurrent revokes of the same invitation: one change, one audit event', async () => {
      const id = (await invite(owner, { email: 'race-revoke@example.test', role: 'OPERATOR' })).body.invitation.id as string;
      const responses = await Promise.all([revoke(owner, id), revoke(owner, id), revoke(owner, id)]);
      expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(new Set(responses.map((r) => r.body.revokedAt)).size).toBe(1);
      expect(await auditRows('member.invitation_revoked')).toHaveLength(1);
    });
  });

  describe('token secrecy', () => {
    it('keeps the raw token and its hash out of every response but create, and out of the audit log', async () => {
      const created = (await invite(owner, { email: 'secret@example.test', role: 'OPERATOR' })).body as CreateInvitationResponse;
      const superseding = (await invite(owner, { email: 'secret@example.test', role: 'OWNER' })).body as CreateInvitationResponse;
      const revoked = await revoke(owner, superseding.invitation.id);
      const listed = await owner.agent.get('/api/v1/members/invitations');
      const again = await revoke(owner, created.invitation.id);
      const conflict = await invite(owner, { email: 'owner@example.test', role: 'OPERATOR' });

      const secrets = [created.token, sha256(created.token), superseding.token, sha256(superseding.token)];
      for (const res of [revoked, listed, again, conflict]) {
        const text = JSON.stringify({ body: res.body, headers: res.headers });
        for (const secret of secrets) expect(text).not.toContain(secret);
      }

      const { rows } = await ctx.pool.query<{ row: string }>(`select row_to_json(a)::text as row from audit_events a`);
      expect(rows.length).toBeGreaterThanOrEqual(4);
      for (const { row } of rows) {
        for (const secret of secrets) expect(row).not.toContain(secret);
        expect(row).not.toMatch(/"token|hash/i);
      }
    });
  });
});
