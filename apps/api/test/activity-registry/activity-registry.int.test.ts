import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACTIVITY_REGISTRY, CSRF_HEADER, REGISTRY_VERSION, type ActivityCatalogDto, type ActivityDto } from '@forgeops/contracts';
import { createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';

const BASE = '/api/v1/activities';

describe('Feature 07 — Activity Registry API', () => {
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
    await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER' });
    await createUser(ctx.pool, { email: 'operator@example.test', role: 'OPERATOR' });
    owner = await login(ctx.app, 'owner@example.test');
    operator = await login(ctx.app, 'operator@example.test');
  });

  it('returns the full catalog with the registry version, for Owners and Operators', async () => {
    for (const s of [owner, operator]) {
      const res = await s.agent.get(BASE).expect(200);
      const body = res.body as ActivityCatalogDto;
      expect(body.registryVersion).toBe(REGISTRY_VERSION);
      expect(body.items.map((a) => `${a.type}@${a.version}`)).toEqual(ACTIVITY_REGISTRY.map((a) => `${a.type}@${a.version}`));
    }
  });

  it('exposes descriptive data only, with JSON Schemas and no executable parts', async () => {
    const body = (await operator.agent.get(BASE).expect(200)).body as ActivityCatalogDto;
    const keys = [
      'type', 'version', 'displayName', 'description', 'category', 'risk', 'approvalRequired', 'simulated',
      'timeoutSeconds', 'retry', 'availability', 'inputFields', 'inputJsonSchema', 'resultJsonSchema',
    ].sort();
    for (const a of body.items) {
      expect(Object.keys(a).sort()).toEqual(keys);
      expect(a).not.toHaveProperty('inputSchema');
      expect(a.inputJsonSchema).toMatchObject({ type: 'object' });
      expect(a.resultJsonSchema).toMatchObject({ type: 'object' });
    }

    const wait = body.items.find((a) => a.type === 'core.wait')!;
    expect(wait.inputJsonSchema).toMatchObject({
      properties: { seconds: { type: 'integer', minimum: 1, maximum: 300 } },
      required: ['seconds'],
      additionalProperties: false,
    });
    // `io: 'input'` — fields with defaults are optional for the author.
    const log = body.items.find((a) => a.type === 'core.log-message')!;
    expect((log.inputJsonSchema as { required: string[] }).required).toEqual(['message']);

    const deploy = body.items.find((a) => a.type === 'release.simulated-deploy')!;
    expect(deploy).toMatchObject({ risk: 'high', approvalRequired: true, simulated: true });
    expect(deploy.description).toMatch(/SIMULATION ONLY/);

    const checkUrl = body.items.find((a) => a.type === 'http.check-url')!;
    expect(checkUrl.availability.status).toBe('unavailable');
    expect(checkUrl.availability.reason).toMatch(/egress/);
  });

  it('returns one activity by type (latest version)', async () => {
    const res = await operator.agent.get(`${BASE}/core.checksum`).expect(200);
    const a = res.body as ActivityDto;
    expect(a).toMatchObject({ type: 'core.checksum', version: 1, risk: 'low', approvalRequired: false });
    expect(a.inputFields.map((f) => f.name)).toEqual(['text']);
  });

  it('returns 404 for unknown or malformed activity types', async () => {
    for (const type of ['core.unknown', 'nope', 'CORE.WAIT', 'x'.repeat(150), '..', 'core.wait;drop']) {
      const res = await operator.agent.get(`${BASE}/${encodeURIComponent(type)}`);
      expect(res.status, type).toBe(404);
    }
    const res = await operator.agent.get(`${BASE}/core.unknown`);
    expect(res.body.code).toBe('ACTIVITY_NOT_FOUND');
  });

  it('requires authentication and is read-only', async () => {
    const http = request(ctx.app.getHttpServer());
    await http.get(BASE).expect(401);
    await http.get(`${BASE}/core.wait`).expect(401);
    const post = await owner.agent.post(BASE).set(CSRF_HEADER, owner.csrf).send({ type: 'evil.shell' });
    expect(post.status).toBe(404);
  });
});
