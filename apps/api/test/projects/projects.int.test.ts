import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, type Page, type ProjectDto } from '@forgeops/contracts';
import { anonymous, createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';

const BASE = '/api/v1/projects';
const MISSING = '00000000-0000-4000-8000-000000000000';

describe('Feature 04 — projects', () => {
  let ctx: TestContext;
  let owner: Session;
  let operator: Session;

  beforeAll(async () => {
    ctx = await startTestApp();
  });
  afterAll(async () => {
    await ctx.close();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.pool);
    await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER', displayName: 'Olivia Owner' });
    await createUser(ctx.pool, { email: 'operator@example.test', role: 'OPERATOR', displayName: 'Oscar Operator' });
    owner = await login(ctx.app, 'owner@example.test');
    operator = await login(ctx.app, 'operator@example.test');
  });

  async function createProject(body: Record<string, unknown>): Promise<ProjectDto> {
    const res = await owner.agent.post(BASE).set(CSRF_HEADER, owner.csrf).send(body);
    expect(res.status).toBe(201);
    return res.body as ProjectDto;
  }

  it('creates a project with repository metadata and never claims an integration', async () => {
    const repository = { provider: 'github', url: 'https://github.com/example/app', defaultBranch: 'main' };
    const p = await createProject({ name: '  Payments  ', slug: 'payments', description: 'Billing', repository });
    expect(p).toMatchObject({
      name: 'Payments',
      slug: 'payments',
      description: 'Billing',
      repository,
      integrationStatus: 'not_configured',
      archived: false,
      createdBy: owner.me.id,
    });
    const got = await operator.agent.get(`${BASE}/${p.id}`).expect(200);
    expect(got.body).toEqual(p);
    const { rows } = await ctx.pool.query(`select actor_id, target_id, metadata from audit_events where action = 'project.created'`);
    expect(rows).toEqual([{ actor_id: owner.me.id, target_id: p.id, metadata: { name: 'Payments', slug: 'payments' } }]);
  });

  it('defaults description and repository', async () => {
    const p = await createProject({ name: 'Minimal', slug: 'minimal' });
    expect(p.description).toBe('');
    expect(p.repository).toBeNull();
  });

  it('rejects a duplicate slug with 409 SLUG_TAKEN and writes no audit event', async () => {
    await createProject({ name: 'A', slug: 'shared' });
    const res = await owner.agent.post(BASE).set(CSRF_HEADER, owner.csrf).send({ name: 'B', slug: 'shared' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SLUG_TAKEN');
    const { rows } = await ctx.pool.query(`select count(*)::int as n from audit_events where action = 'project.created'`);
    expect(rows[0].n).toBe(1);
  });

  it('serialises concurrent creates of the same slug (exactly one succeeds)', async () => {
    const results = await Promise.all(
      [1, 2, 3].map((i) => owner.agent.post(BASE).set(CSRF_HEADER, owner.csrf).send({ name: `P${i}`, slug: 'race' })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });

  it.each([
    ['empty name', { name: '', slug: 'ok-slug' }],
    ['very long name', { name: 'x'.repeat(101), slug: 'ok-slug' }],
    ['uppercase slug', { name: 'N', slug: 'Bad-Slug' }],
    ['one-character slug', { name: 'N', slug: 'a' }],
    ['slug starting with dash', { name: 'N', slug: '-abc' }],
    ['too long description', { name: 'N', slug: 'ok-slug', description: 'd'.repeat(2001) }],
    ['http repository URL', { name: 'N', slug: 'ok-slug', repository: { provider: 'github', url: 'http://x.test/r', defaultBranch: 'main' } }],
    ['unknown provider', { name: 'N', slug: 'ok-slug', repository: { provider: 'svn', url: 'https://x.test/r', defaultBranch: 'main' } }],
    ['bad branch', { name: 'N', slug: 'ok-slug', repository: { provider: 'other', url: 'https://x.test/r', defaultBranch: 'main branch' } }],
    ['unknown field', { name: 'N', slug: 'ok-slug', integrationStatus: 'connected' }],
  ])('rejects invalid input: %s', async (_label, body) => {
    const res = await owner.agent.post(BASE).set(CSRF_HEADER, owner.csrf).send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
  });

  it('updates name, description and repository; slug is immutable', async () => {
    const p = await createProject({ name: 'Old', slug: 'old' });
    const res = await owner.agent
      .patch(`${BASE}/${p.id}`)
      .set(CSRF_HEADER, owner.csrf)
      .send({ name: 'New', description: 'Desc', repository: { provider: 'gitlab', url: 'https://gitlab.test/g/r', defaultBranch: 'release/1.x' } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'New', description: 'Desc', slug: 'old', repository: { provider: 'gitlab' } });
    expect(new Date(res.body.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(p.updatedAt).getTime());
    const cleared = await owner.agent.patch(`${BASE}/${p.id}`).set(CSRF_HEADER, owner.csrf).send({ repository: null });
    expect(cleared.body.repository).toBeNull();
    const slug = await owner.agent.patch(`${BASE}/${p.id}`).set(CSRF_HEADER, owner.csrf).send({ slug: 'renamed' });
    expect(slug.status).toBe(400);
    const { rows } = await ctx.pool.query(`select metadata from audit_events where action = 'project.updated' order by occurred_at`);
    expect(rows[0].metadata.fields).toEqual(['name', 'description', 'repository']);
  });

  it('archives and restores (idempotently), and archived projects cannot be edited', async () => {
    const p = await createProject({ name: 'Arc', slug: 'arc' });
    const archived = await owner.agent.post(`${BASE}/${p.id}/archive`).set(CSRF_HEADER, owner.csrf);
    expect(archived.status).toBe(200);
    expect(archived.body.archived).toBe(true);
    await owner.agent.post(`${BASE}/${p.id}/archive`).set(CSRF_HEADER, owner.csrf).expect(200);

    const edit = await owner.agent.patch(`${BASE}/${p.id}`).set(CSRF_HEADER, owner.csrf).send({ name: 'Nope' });
    expect(edit.status).toBe(409);
    expect(edit.body.code).toBe('PROJECT_ARCHIVED');

    const restored = await owner.agent.post(`${BASE}/${p.id}/restore`).set(CSRF_HEADER, owner.csrf);
    expect(restored.status).toBe(200);
    expect(restored.body.archived).toBe(false);
    await owner.agent.post(`${BASE}/${p.id}/restore`).set(CSRF_HEADER, owner.csrf).expect(200);

    const { rows } = await ctx.pool.query(
      `select action from audit_events where target_id = $1 and action in ('project.archived','project.restored') order by occurred_at`,
      [p.id],
    );
    expect(rows.map((r) => r.action)).toEqual(['project.archived', 'project.restored']);
  });

  it('lists with archived filter, search, sort and pagination', async () => {
    const alpha = await createProject({ name: 'Alpha', slug: 'alpha' });
    await createProject({ name: 'beta', slug: 'beta' });
    await createProject({ name: 'Gamma 100%', slug: 'gamma' });
    await owner.agent.post(`${BASE}/${alpha.id}/archive`).set(CSRF_HEADER, owner.csrf).expect(200);

    const active = (await operator.agent.get(BASE).expect(200)).body as Page<ProjectDto>;
    expect(active.total).toBe(2);
    expect(active.items.every((p) => !p.archived)).toBe(true);

    const archivedOnly = (await operator.agent.get(`${BASE}?archived=true`).expect(200)).body as Page<ProjectDto>;
    expect(archivedOnly.items.map((p) => p.slug)).toEqual(['alpha']);

    const byName = (await operator.agent.get(`${BASE}?archived=all&sort=name&order=asc`).expect(200)).body as Page<ProjectDto>;
    expect(byName.items.map((p) => p.name)).toEqual(['Alpha', 'beta', 'Gamma 100%']);

    const page2 = (await operator.agent.get(`${BASE}?archived=all&sort=name&order=asc&page=2&pageSize=2`).expect(200)).body as Page<ProjectDto>;
    expect(page2).toMatchObject({ page: 2, pageSize: 2, total: 3 });
    expect(page2.items.map((p) => p.name)).toEqual(['Gamma 100%']);

    const search = (await operator.agent.get(`${BASE}?q=BET`).expect(200)).body as Page<ProjectDto>;
    expect(search.items.map((p) => p.slug)).toEqual(['beta']);
    // LIKE wildcards are matched literally.
    const wildcard = (await operator.agent.get(`${BASE}?q=${encodeURIComponent('%')}`).expect(200)).body as Page<ProjectDto>;
    expect(wildcard.items.map((p) => p.slug)).toEqual(['gamma']);
    const underscore = (await operator.agent.get(`${BASE}?q=_`).expect(200)).body as Page<ProjectDto>;
    expect(underscore.total).toBe(0);

    await operator.agent.get(`${BASE}?pageSize=101`).expect(400);
    await operator.agent.get(`${BASE}?sort=slug`).expect(400);
    await operator.agent.get(`${BASE}?page=0`).expect(400);
  });

  it('enforces permissions: Operators can read but not change projects', async () => {
    const p = await createProject({ name: 'Perm', slug: 'perm' });
    await operator.agent.get(BASE).expect(200);
    await operator.agent.get(`${BASE}/${p.id}`).expect(200);
    const attempts = [
      operator.agent.post(BASE).set(CSRF_HEADER, operator.csrf).send({ name: 'X', slug: 'x-slug' }),
      operator.agent.patch(`${BASE}/${p.id}`).set(CSRF_HEADER, operator.csrf).send({ name: 'X' }),
      operator.agent.post(`${BASE}/${p.id}/archive`).set(CSRF_HEADER, operator.csrf),
      operator.agent.post(`${BASE}/${p.id}/restore`).set(CSRF_HEADER, operator.csrf),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
    }
    const { rows } = await ctx.pool.query(`select name, archived from projects`);
    expect(rows).toEqual([{ name: 'Perm', archived: false }]);
  });

  it('rejects unauthenticated requests with 401 and state changes without CSRF with 403', async () => {
    const p = await createProject({ name: 'Auth', slug: 'auth' });
    const http = request(ctx.app.getHttpServer());
    await http.get(BASE).expect(401);
    await http.get(`${BASE}/${p.id}`).expect(401);
    const anon = await anonymous(ctx.app);
    const res = await anon.agent.post(BASE).set(CSRF_HEADER, anon.csrf).send({ name: 'X', slug: 'xx' });
    expect(res.status).toBe(401);

    const noCsrf = [
      owner.agent.post(BASE).send({ name: 'X', slug: 'xx' }),
      owner.agent.patch(`${BASE}/${p.id}`).send({ name: 'X' }),
      owner.agent.post(`${BASE}/${p.id}/archive`),
      owner.agent.post(`${BASE}/${p.id}/restore`),
    ];
    for (const r of await Promise.all(noCsrf)) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('CSRF_INVALID');
    }
  });

  it('returns 404 for malformed and unknown ids', async () => {
    for (const path of [`${BASE}/not-a-uuid`, `${BASE}/${MISSING}`]) {
      const res = await owner.agent.get(path);
      expect(res.status).toBe(404);
    }
    expect((await owner.agent.get(`${BASE}/${MISSING}`)).body.code).toBe('PROJECT_NOT_FOUND');
    await owner.agent.patch(`${BASE}/not-a-uuid`).set(CSRF_HEADER, owner.csrf).send({ name: 'X' }).expect(404);
    await owner.agent.post(`${BASE}/${MISSING}/archive`).set(CSRF_HEADER, owner.csrf).expect(404);
    await owner.agent.post(`${BASE}/${MISSING}/restore`).set(CSRF_HEADER, owner.csrf).expect(404);
  });
});
