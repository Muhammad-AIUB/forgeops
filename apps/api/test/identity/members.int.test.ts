import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, type Page, type UserDto } from '@forgeops/contracts';
import { anonymous, createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';

const NEW_PASSWORD = 'a-brand-new-long-password';
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

describe('Feature 02 — team and role management', () => {
  let ctx: TestContext;
  let ownerId: string;
  let operatorId: string;
  let owner: Session;

  beforeAll(async () => {
    ctx = await startTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.pool);
    ownerId = (await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER', displayName: 'Olivia Owner' })).id;
    operatorId = (await createUser(ctx.pool, { email: 'op@example.test', role: 'OPERATOR', displayName: 'Oscar Operator' })).id;
    owner = await login(ctx.app, 'owner@example.test');
  });

  const auditRows = async (action: string) =>
    (await ctx.pool.query(`select actor_id, target_id, severity, metadata from audit_events where action = $1`, [action])).rows;

  describe('access control', () => {
    it('rejects an Operator on every Owner-only endpoint with 403', async () => {
      const op = await login(ctx.app, 'op@example.test');
      const calls = [
        op.agent.get('/api/v1/members'),
        op.agent.post('/api/v1/members').set(CSRF_HEADER, op.csrf).send({ email: 'x@example.test', displayName: 'X', role: 'OPERATOR', initialPassword: NEW_PASSWORD }),
        op.agent.patch(`/api/v1/members/${operatorId}`).set(CSRF_HEADER, op.csrf).send({ role: 'OWNER' }),
        op.agent.post(`/api/v1/members/${ownerId}/deactivate`).set(CSRF_HEADER, op.csrf),
        op.agent.post(`/api/v1/members/${ownerId}/reactivate`).set(CSRF_HEADER, op.csrf),
      ];
      for (const res of await Promise.all(calls)) {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('FORBIDDEN');
      }
      const { rows } = await ctx.pool.query(`select role from users where id = $1`, [operatorId]);
      expect(rows[0].role).toBe('OPERATOR');
      expect(await auditRows('member.created')).toHaveLength(0);
    });

    it('rejects unauthenticated requests with 401', async () => {
      const anon = await anonymous(ctx.app);
      expect((await request(ctx.app.getHttpServer()).get('/api/v1/members')).status).toBe(401);
      const res = await anon.agent.post(`/api/v1/members/${operatorId}/deactivate`).set(CSRF_HEADER, anon.csrf);
      expect(res.status).toBe(401);
    });

    it('rejects state-changing requests without the CSRF header', async () => {
      const res = await owner.agent.post(`/api/v1/members/${operatorId}/deactivate`);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('CSRF_INVALID');
      const patch = await owner.agent.patch(`/api/v1/members/${operatorId}`).send({ role: 'OWNER' });
      expect(patch.status).toBe(403);
      const { rows } = await ctx.pool.query(`select role, active from users where id = $1`, [operatorId]);
      expect(rows[0]).toEqual({ role: 'OPERATOR', active: true });
    });

    it('returns 404 for malformed and unknown ids', async () => {
      for (const path of ['not-a-uuid', UNKNOWN_ID]) {
        const patch = await owner.agent.patch(`/api/v1/members/${path}`).set(CSRF_HEADER, owner.csrf).send({ displayName: 'Z' });
        const deact = await owner.agent.post(`/api/v1/members/${path}/deactivate`).set(CSRF_HEADER, owner.csrf);
        const react = await owner.agent.post(`/api/v1/members/${path}/reactivate`).set(CSRF_HEADER, owner.csrf);
        expect([patch.status, deact.status, react.status]).toEqual([404, 404, 404]);
      }
    });
  });

  describe('listing', () => {
    beforeEach(async () => {
      for (let i = 1; i <= 5; i++) {
        await createUser(ctx.pool, { email: `dev${i}@example.test`, role: 'OPERATOR', displayName: `Dev ${i}`, active: i !== 5 });
      }
    });

    it('paginates and never exposes password hashes', async () => {
      const res = await owner.agent.get('/api/v1/members?page=2&pageSize=3');
      expect(res.status).toBe(200);
      const body = res.body as Page<UserDto>;
      expect(body).toMatchObject({ total: 7, page: 2, pageSize: 3 });
      expect(body.items).toHaveLength(3);
      const page1 = (await owner.agent.get('/api/v1/members?page=1&pageSize=3')).body as Page<UserDto>;
      const ids = new Set([...page1.items, ...body.items].map((u) => u.id));
      expect(ids.size).toBe(6);
      expect(JSON.stringify(body)).not.toMatch(/passwordHash|argon2/i);
    });

    it('filters by q (email or name, wildcard-safe), role and active', async () => {
      const byName = (await owner.agent.get('/api/v1/members?q=dev%203')).body as Page<UserDto>;
      expect(byName.items.map((u) => u.email)).toEqual(['dev3@example.test']);
      const byEmail = (await owner.agent.get('/api/v1/members?q=OWNER@')).body as Page<UserDto>;
      expect(byEmail.items.map((u) => u.id)).toEqual([ownerId]);
      const wildcard = (await owner.agent.get('/api/v1/members?q=%25')).body as Page<UserDto>;
      expect(wildcard.total).toBe(0);
      const owners = (await owner.agent.get('/api/v1/members?role=OWNER')).body as Page<UserDto>;
      expect(owners.items.map((u) => u.id)).toEqual([ownerId]);
      const inactive = (await owner.agent.get('/api/v1/members?active=false')).body as Page<UserDto>;
      expect(inactive.items.map((u) => u.email)).toEqual(['dev5@example.test']);
      const activeOps = (await owner.agent.get('/api/v1/members?active=true&role=OPERATOR')).body as Page<UserDto>;
      expect(activeOps.total).toBe(5);
    });

    it('rejects invalid query values with 400', async () => {
      for (const qs of ['page=0', 'pageSize=101', 'role=ADMIN', 'active=yes', 'page=abc']) {
        const res = await owner.agent.get(`/api/v1/members?${qs}`);
        expect(res.status, qs).toBe(400);
        expect(res.body.code).toBe('VALIDATION_FAILED');
      }
    });
  });

  describe('create', () => {
    it('creates a member who can log in with the initial password, and audits it', async () => {
      const res = await owner.agent
        .post('/api/v1/members')
        .set(CSRF_HEADER, owner.csrf)
        .send({ email: ' New.Person@Example.test ', displayName: '  New Person ', role: 'OPERATOR', initialPassword: NEW_PASSWORD });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ email: 'new.person@example.test', displayName: 'New Person', role: 'OPERATOR', active: true, lastLoginAt: null });
      expect(JSON.stringify(res.body)).not.toMatch(/password/i);
      const { rows } = await ctx.pool.query(`select password_hash from users where id = $1`, [res.body.id]);
      expect(rows[0].password_hash).toMatch(/^\$argon2id\$/);
      const s = await login(ctx.app, 'new.person@example.test', NEW_PASSWORD);
      expect(s.me.role).toBe('OPERATOR');
      const audit = await auditRows('member.created');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actor_id: ownerId, target_id: res.body.id, severity: 'security' });
      // ADR-026 §7: the shared insert path records how the member was created.
      expect(audit[0].metadata).toEqual({ email: 'new.person@example.test', displayName: 'New Person', role: 'OPERATOR', via: 'direct' });
      expect(JSON.stringify(audit)).not.toContain(NEW_PASSWORD);
    });

    it('rejects a duplicate email (case-insensitive) with 409 EMAIL_TAKEN', async () => {
      const res = await owner.agent
        .post('/api/v1/members')
        .set(CSRF_HEADER, owner.csrf)
        .send({ email: 'OP@example.test', displayName: 'Dup', role: 'OPERATOR', initialPassword: NEW_PASSWORD });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('EMAIL_TAKEN');
    });

    it('maps a concurrent duplicate create to EMAIL_TAKEN, not 500', async () => {
      const body = { email: 'race@example.test', displayName: 'Race', role: 'OPERATOR', initialPassword: NEW_PASSWORD };
      const results = await Promise.all([1, 2, 3].map(() => owner.agent.post('/api/v1/members').set(CSRF_HEADER, owner.csrf).send(body)));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 409, 409]);
      const { rows } = await ctx.pool.query(`select count(*)::int as n from users where email = 'race@example.test'`);
      expect(rows[0].n).toBe(1);
      // The losers rolled back entirely: one member.created event, for the one user that exists.
      expect(await auditRows('member.created')).toHaveLength(1);
    });

    it('rejects malformed, weak and extra fields with 400', async () => {
      const base = { email: 'ok@example.test', displayName: 'Ok', role: 'OPERATOR', initialPassword: NEW_PASSWORD };
      const bad = [
        { ...base, email: 'not-an-email' },
        { ...base, initialPassword: 'short' },
        { ...base, role: 'ADMIN' },
        { ...base, displayName: '   ' },
        { ...base, active: false },
        { ...base, passwordHash: 'x' },
        { email: 'ok@example.test' },
      ];
      for (const body of bad) {
        const res = await owner.agent.post('/api/v1/members').set(CSRF_HEADER, owner.csrf).send(body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.body.code).toBe('VALIDATION_FAILED');
      }
      const { rows } = await ctx.pool.query(`select count(*)::int as n from users`);
      expect(rows[0].n).toBe(2);
    });
  });

  describe('update', () => {
    it('updates the display name and audits member.updated', async () => {
      const res = await owner.agent.patch(`/api/v1/members/${operatorId}`).set(CSRF_HEADER, owner.csrf).send({ displayName: 'Oscar O.' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: operatorId, displayName: 'Oscar O.', role: 'OPERATOR' });
      expect(await auditRows('member.updated')).toHaveLength(1);
      expect(await auditRows('member.role_changed')).toHaveLength(0);
    });

    it('does not audit a no-op update', async () => {
      const res = await owner.agent.patch(`/api/v1/members/${operatorId}`).set(CSRF_HEADER, owner.csrf).send({ role: 'OPERATOR' });
      expect(res.status).toBe(200);
      expect(await auditRows('member.role_changed')).toHaveLength(0);
    });

    it('rejects an empty or extra-field patch with 400', async () => {
      for (const body of [{}, { email: 'x@example.test' }, { role: 'ADMIN' }, { displayName: '' }, { active: false }]) {
        const res = await owner.agent.patch(`/api/v1/members/${operatorId}`).set(CSRF_HEADER, owner.csrf).send(body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
    });

    it('applies role changes mid-session on the next request (promotion and demotion)', async () => {
      const op = await login(ctx.app, 'op@example.test');
      expect((await op.agent.get('/api/v1/members')).status).toBe(403);

      const promote = await owner.agent.patch(`/api/v1/members/${operatorId}`).set(CSRF_HEADER, owner.csrf).send({ role: 'OWNER' });
      expect(promote.status).toBe(200);
      expect(promote.body.role).toBe('OWNER');
      const audit = await auditRows('member.role_changed');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ severity: 'security', metadata: { from: 'OPERATOR', to: 'OWNER' } });

      // Same session, no re-login.
      expect((await op.agent.get('/api/v1/members')).status).toBe(200);
      expect((await op.agent.get('/api/v1/auth/me')).body.permissions).toContain('member:manage');

      await owner.agent.patch(`/api/v1/members/${operatorId}`).set(CSRF_HEADER, owner.csrf).send({ role: 'OPERATOR' }).expect(200);
      expect((await op.agent.get('/api/v1/members')).status).toBe(403);
      expect((await op.agent.get('/api/v1/auth/me')).body.permissions).not.toContain('member:manage');
    });

    it('refuses to demote the last active Owner (including self) with 409 LAST_OWNER', async () => {
      const res = await owner.agent.patch(`/api/v1/members/${ownerId}`).set(CSRF_HEADER, owner.csrf).send({ role: 'OPERATOR' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('LAST_OWNER');
      // An inactive Owner does not count towards the invariant.
      await createUser(ctx.pool, { email: 'old-owner@example.test', role: 'OWNER', active: false });
      const again = await owner.agent.patch(`/api/v1/members/${ownerId}`).set(CSRF_HEADER, owner.csrf).send({ role: 'OPERATOR' });
      expect(again.status).toBe(409);
      const { rows } = await ctx.pool.query(`select role from users where id = $1`, [ownerId]);
      expect(rows[0].role).toBe('OWNER');
    });

    it('allows an Owner to demote themself when another active Owner exists', async () => {
      await createUser(ctx.pool, { email: 'owner2@example.test', role: 'OWNER' });
      const res = await owner.agent.patch(`/api/v1/members/${ownerId}`).set(CSRF_HEADER, owner.csrf).send({ role: 'OPERATOR' });
      expect(res.status).toBe(200);
      expect((await owner.agent.get('/api/v1/members')).status).toBe(403);
    });

    it('never removes the last Owner under concurrent demotions', async () => {
      const owner2 = await createUser(ctx.pool, { email: 'owner2@example.test', role: 'OWNER' });
      const s2 = await login(ctx.app, 'owner2@example.test');
      const results = await Promise.all([
        owner.agent.patch(`/api/v1/members/${owner2.id}`).set(CSRF_HEADER, owner.csrf).send({ role: 'OPERATOR' }),
        s2.agent.patch(`/api/v1/members/${ownerId}`).set(CSRF_HEADER, s2.csrf).send({ role: 'OPERATOR' }),
      ]);
      const statuses = results.map((r) => r.status);
      // One wins; the other either sees LAST_OWNER or, if it lost its permission first, 403.
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect(statuses.filter((s) => s === 409 || s === 403)).toHaveLength(1);
      const { rows } = await ctx.pool.query(`select count(*)::int as n from users where role = 'OWNER' and active`);
      expect(rows[0].n).toBe(1);
    });

    it('never removes the last Owner under a concurrent demotion and deactivation', async () => {
      const owner2 = await createUser(ctx.pool, { email: 'owner2@example.test', role: 'OWNER' });
      const owner3 = await createUser(ctx.pool, { email: 'owner3@example.test', role: 'OWNER' });
      const s3 = await login(ctx.app, 'owner3@example.test');
      // Round 1: both requests target owner2 (3 Owners, so either order is allowed).
      // Round 2: the remaining two Owners remove each other concurrently; exactly one must survive.
      await Promise.all([
        s3.agent.patch(`/api/v1/members/${owner2.id}`).set(CSRF_HEADER, s3.csrf).send({ role: 'OPERATOR' }),
        owner.agent.post(`/api/v1/members/${owner2.id}/deactivate`).set(CSRF_HEADER, owner.csrf),
      ]);
      await Promise.all([
        s3.agent.patch(`/api/v1/members/${ownerId}`).set(CSRF_HEADER, s3.csrf).send({ role: 'OPERATOR' }),
        owner.agent.post(`/api/v1/members/${owner3.id}/deactivate`).set(CSRF_HEADER, owner.csrf),
      ]);
      const { rows } = await ctx.pool.query(`select count(*)::int as n from users where role = 'OWNER' and active`);
      expect(rows[0].n).toBe(1);
    });
  });

  describe('deactivate and reactivate', () => {
    it('deactivates a member, revokes their sessions and audits it', async () => {
      const op = await login(ctx.app, 'op@example.test');
      const op2 = await login(ctx.app, 'op@example.test');
      await op.agent.get('/api/v1/auth/me').expect(200);

      const res = await owner.agent.post(`/api/v1/members/${operatorId}/deactivate`).set(CSRF_HEADER, owner.csrf);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: operatorId, active: false });

      expect((await op.agent.get('/api/v1/auth/me')).status).toBe(401);
      expect((await op2.agent.get('/api/v1/auth/me')).status).toBe(401);
      const { rows } = await ctx.pool.query(`select revoked_reason from sessions where user_id = $1`, [operatorId]);
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.revoked_reason === 'user_deactivated')).toBe(true);
      await expect(login(ctx.app, 'op@example.test')).rejects.toThrow(/401/);

      const audit = await auditRows('member.deactivated');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actor_id: ownerId, target_id: operatorId, severity: 'security' });
      // The owner's own session is untouched.
      await owner.agent.get('/api/v1/auth/me').expect(200);
    });

    it('is idempotent for an already inactive member', async () => {
      await owner.agent.post(`/api/v1/members/${operatorId}/deactivate`).set(CSRF_HEADER, owner.csrf).expect(200);
      const again = await owner.agent.post(`/api/v1/members/${operatorId}/deactivate`).set(CSRF_HEADER, owner.csrf);
      expect(again.status).toBe(200);
      expect(again.body.active).toBe(false);
      expect(await auditRows('member.deactivated')).toHaveLength(1);
    });

    it('refuses self-deactivation with 409 CANNOT_DEACTIVATE_SELF', async () => {
      await createUser(ctx.pool, { email: 'owner2@example.test', role: 'OWNER' });
      const res = await owner.agent.post(`/api/v1/members/${ownerId}/deactivate`).set(CSRF_HEADER, owner.csrf);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('CANNOT_DEACTIVATE_SELF');
      await owner.agent.get('/api/v1/auth/me').expect(200);
    });

    it('allows deactivating another Owner while one active Owner remains', async () => {
      const owner2 = await createUser(ctx.pool, { email: 'owner2@example.test', role: 'OWNER' });
      const res = await owner.agent.post(`/api/v1/members/${owner2.id}/deactivate`).set(CSRF_HEADER, owner.csrf);
      expect(res.status).toBe(200);
    });

    it('reactivates a member, who can then log in again; audited once and idempotent', async () => {
      await owner.agent.post(`/api/v1/members/${operatorId}/deactivate`).set(CSRF_HEADER, owner.csrf).expect(200);
      const res = await owner.agent.post(`/api/v1/members/${operatorId}/reactivate`).set(CSRF_HEADER, owner.csrf);
      expect(res.status).toBe(200);
      expect(res.body.active).toBe(true);
      await owner.agent.post(`/api/v1/members/${operatorId}/reactivate`).set(CSRF_HEADER, owner.csrf).expect(200);
      expect(await auditRows('member.reactivated')).toHaveLength(1);
      const s = await login(ctx.app, 'op@example.test');
      expect(s.me.active).toBe(true);
    });
  });
});
