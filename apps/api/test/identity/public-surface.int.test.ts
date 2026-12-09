import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryService, MetadataScanner, ModulesContainer, Reflector } from '@nestjs/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER } from '@forgeops/contracts';
import { IS_PUBLIC } from '../../src/common/auth/decorators';
import { anonymous, createUser, login, resetDatabase, startTestApp, TEST_PASSWORD, type TestContext } from '../support/test-app';

/**
 * ADR-027 (amends ADR-026): the only public way to create an account is self-service sign-up, which always creates a
 * new, separate workspace. Joining an existing workspace needs an Owner (POST /members) or a valid invitation. These
 * tests pin the public surface so a new unauthenticated route that could create or join an account cannot appear
 * unnoticed.
 */
describe('public surface — no way into an existing workspace without an Owner (ADR-026, ADR-027)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await startTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.pool);
    await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER' });
    await createUser(ctx.pool, { email: 'operator@example.test', role: 'OPERATOR' });
  });

  async function userCount(): Promise<number> {
    const { rows } = await ctx.pool.query<{ n: string }>('select count(*)::text as n from users');
    return Number(rows[0]!.n);
  }

  it('exposes only the documented public routes', () => {
    const discovery = new DiscoveryService(ctx.app.get(ModulesContainer));
    const scanner = new MetadataScanner();
    const reflector = new Reflector();
    const publicRoutes: string[] = [];
    for (const wrapper of discovery.getControllers()) {
      const { instance, metatype } = wrapper;
      if (!instance || !metatype) continue;
      const proto = Object.getPrototypeOf(instance) as Record<string, unknown>;
      const base = String(Reflect.getMetadata(PATH_METADATA, metatype) ?? '');
      for (const name of scanner.getAllMethodNames(proto)) {
        const handler = proto[name] as (...args: unknown[]) => unknown;
        const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
        if (path === undefined) continue;
        if (!reflector.getAllAndOverride<boolean>(IS_PUBLIC, [handler, metatype])) continue;
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod];
        publicRoutes.push(`${method} /${[base, path].filter((p) => p && p !== '/').join('/')}`);
      }
    }
    expect(publicRoutes.sort()).toEqual(
      [
        'GET /auth/csrf',
        'GET /health',
        'GET /ready',
        'POST /auth/invitations/accept',
        'POST /auth/invitations/preview',
        'POST /auth/login',
        'POST /auth/signup',
      ].sort(),
    );
  });

  it('has no other unauthenticated registration endpoint', async () => {
    const { agent, csrf } = await anonymous(ctx.app);
    const body = { email: 'intruder@example.test', displayName: 'Intruder', password: TEST_PASSWORD, role: 'OWNER', initialPassword: TEST_PASSWORD };
    for (const path of ['/auth/register', '/auth/sign-up', '/register', '/signup', '/users', '/auth/users', '/members', '/members/invitations']) {
      const res = await agent.post(`/api/v1${path}`).set(CSRF_HEADER, csrf).send(body);
      expect([401, 404], `${path} → ${res.status}`).toContain(res.status);
    }
    expect(await userCount()).toBe(2);
  });

  it('sign-up cannot choose a role or a workspace: it accepts no such fields and always creates a new workspace', async () => {
    const { agent, csrf } = await anonymous(ctx.app);
    const base = { email: 'intruder@example.test', displayName: 'Intruder', password: TEST_PASSWORD };
    const { rows } = await ctx.pool.query<{ workspace_id: string }>(`select workspace_id from users where email = 'owner@example.test'`);
    const existing = rows[0]!.workspace_id;
    for (const extra of [{ role: 'OPERATOR' }, { workspaceId: existing }, { workspace_id: existing }, { invitationToken: 'x' }]) {
      const res = await agent.post('/api/v1/auth/signup').set(CSRF_HEADER, csrf).send({ ...base, ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect(res.body.code).toBe('VALIDATION_FAILED');
    }
    expect(await userCount()).toBe(2);

    const created = await agent.post('/api/v1/auth/signup').set(CSRF_HEADER, csrf).send(base).expect(201);
    expect(created.body.workspace.id).not.toBe(existing);
    const members = await agent.get('/api/v1/members').expect(200);
    expect((members.body.items as Array<{ email: string }>).map((m) => m.email)).toEqual(['intruder@example.test']);
  });

  it('keeps direct member creation Owner-only', async () => {
    const operator = await login(ctx.app, 'operator@example.test');
    const denied = await operator.agent
      .post('/api/v1/members')
      .set(CSRF_HEADER, operator.csrf)
      .send({ email: 'new@example.test', displayName: 'New', role: 'OPERATOR', initialPassword: TEST_PASSWORD });
    expect(denied.status).toBe(403);
    const invite = await operator.agent.post('/api/v1/members/invitations').set(CSRF_HEADER, operator.csrf).send({ email: 'new@example.test', role: 'OPERATOR' });
    expect(invite.status).toBe(403);
    expect(await userCount()).toBe(2);

    const owner = await login(ctx.app, 'owner@example.test');
    await owner.agent
      .post('/api/v1/members')
      .set(CSRF_HEADER, owner.csrf)
      .send({ email: 'new@example.test', displayName: 'New', role: 'OPERATOR', initialPassword: TEST_PASSWORD })
      .expect(201);
    expect(await userCount()).toBe(3);
  });

  it('creates an account through an invitation only, without signing the new member in', async () => {
    const owner = await login(ctx.app, 'owner@example.test');
    const created = await owner.agent.post('/api/v1/members/invitations').set(CSRF_HEADER, owner.csrf).send({ email: 'invitee@example.test', role: 'OPERATOR' });
    expect(created.status).toBe(201);
    const token = (created.body as { token: string }).token;

    const { agent, csrf } = await anonymous(ctx.app);
    const accepted = await agent.post('/api/v1/auth/invitations/accept').set(CSRF_HEADER, csrf).send({ token, displayName: 'Invitee', password: TEST_PASSWORD });
    expect(accepted.status).toBe(201);
    expect(([] as string[]).concat(accepted.headers['set-cookie'] ?? []).some((c) => c.startsWith('forgeops_session='))).toBe(false);
    await agent.get('/api/v1/auth/me').expect(401);

    // A second acceptance of the same link cannot create another account.
    const again = await agent.post('/api/v1/auth/invitations/accept').set(CSRF_HEADER, csrf).send({ token, displayName: 'Again', password: TEST_PASSWORD });
    expect(again.status).toBe(400);
    expect(again.body.code).toBe('INVITATION_INVALID');
    expect(await userCount()).toBe(3);

    // The new member signs in like everyone else.
    const session = await login(ctx.app, 'invitee@example.test');
    expect(session.me).toMatchObject({ email: 'invitee@example.test', role: 'OPERATOR', displayName: 'Invitee' });
  });
});
