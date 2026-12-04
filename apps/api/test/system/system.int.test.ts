import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REGISTRY_VERSION, type ComponentHealthDto, type SystemHealthDto } from '@forgeops/contracts';
import { TemporalGateway } from '../../src/modules/execution/temporal/temporal-gateway';
import { createUser, login, resetDatabase, startTestApp, type Session, type TestContext } from '../support/test-app';
import { FakeTemporalGateway } from '../execution/fixtures';

type Mode = 'ok' | 'error' | 'hang';

function byName(body: SystemHealthDto): Record<string, ComponentHealthDto> {
  return Object.fromEntries(body.components.map((c) => [c.name, c]));
}

describe('System health and info (Feature 13)', () => {
  let ctx: TestContext;
  const gateway = new FakeTemporalGateway();
  let server: http.Server;
  let mode: Mode = 'ok';
  const hanging: http.ServerResponse[] = [];
  let operator: Session;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url !== '/healthz') {
        res.writeHead(404).end();
      } else if (mode === 'ok') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
      } else if (mode === 'error') {
        res.writeHead(500).end();
      } else {
        hanging.push(res); // never answers
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    ctx = await startTestApp(
      { WORKER_RUNTIME_URL: `http://127.0.0.1:${port}`, APP_VERSION: '9.9.9', GIT_COMMIT: 'abc1234', TEMPORAL_NAMESPACE: 'forgeops-test' },
      [{ provide: TemporalGateway, useValue: gateway }],
    );
  });
  afterAll(async () => {
    for (const res of hanging) res.destroy();
    await ctx.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(async () => {
    gateway.reset();
    mode = 'ok';
    await resetDatabase(ctx.pool);
    await createUser(ctx.pool, { email: 'op@example.test', role: 'OPERATOR' });
    operator = await login(ctx.app, 'op@example.test');
  });

  it('is healthy when every real check passes (Operators may read it)', async () => {
    const res = await operator.agent.get('/api/v1/system/health').expect(200);
    const body = res.body as SystemHealthDto;
    expect(body.status).toBe('healthy');
    const c = byName(body);
    expect(Object.keys(c).sort()).toEqual([
      'activity-registry',
      'approval-signal-delivery',
      'control-plane-worker',
      'database',
      'temporal',
      'worker-runtime',
    ]);
    expect(c['approval-signal-delivery']).toMatchObject({ status: 'up', detail: 'All committed approval decisions delivered' });
    expect(c.database).toMatchObject({ status: 'up' });
    expect(c.database!.latencyMs).toBeGreaterThanOrEqual(0);
    expect(c['worker-runtime']).toMatchObject({ status: 'up' });
    expect(c['activity-registry']!.detail).toContain(REGISTRY_VERSION);
    expect(c['activity-registry']!.detail).toMatch(/\d+ activities/);
  });

  it('is degraded when the Worker Runtime answers with an error and Temporal is unknown', async () => {
    mode = 'error';
    const checkedAt = new Date().toISOString();
    gateway.health = [
      { name: 'temporal', status: 'unknown', detail: 'Temporal client not configured', latencyMs: null, checkedAt },
      { name: 'control-plane-worker', status: 'unknown', detail: 'Temporal client not configured', latencyMs: null, checkedAt },
    ];
    const body = (await operator.agent.get('/api/v1/system/health').expect(200)).body as SystemHealthDto;
    expect(body.status).toBe('degraded');
    expect(byName(body)['worker-runtime']).toMatchObject({ status: 'down', detail: 'Worker Runtime answered HTTP 500' });
    expect(byName(body).temporal!.status).toBe('unknown');
  });

  it('reports the Worker Runtime down after the 2 s timeout when it does not answer', async () => {
    mode = 'hang';
    const started = Date.now();
    const body = (await operator.agent.get('/api/v1/system/health').expect(200)).body as SystemHealthDto;
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1900);
    expect(elapsed).toBeLessThan(6000);
    expect(body.status).toBe('degraded');
    expect(byName(body)['worker-runtime']).toMatchObject({ status: 'down' });
    expect(byName(body)['worker-runtime']!.detail).toMatch(/did not answer within 2 s/);
  });

  it('reports orchestration unknown when the gateway health check throws, and redacts URLs in details', async () => {
    gateway.health = new Error('boom at temporal://user:pw@10.0.0.9:7233');
    let body = (await operator.agent.get('/api/v1/system/health').expect(200)).body as SystemHealthDto;
    expect(byName(body).temporal).toMatchObject({ status: 'unknown', detail: 'Health check failed' });
    expect(body.status).toBe('degraded');

    const checkedAt = new Date().toISOString();
    gateway.health = [
      { name: 'temporal', status: 'down', detail: 'cannot reach http://admin:hunter2@temporal.internal:7233/ns', latencyMs: null, checkedAt },
      { name: 'control-plane-worker', status: 'down', detail: 'no pollers at 10.0.0.9:7233', latencyMs: null, checkedAt },
    ];
    body = (await operator.agent.get('/api/v1/system/health').expect(200)).body as SystemHealthDto;
    const json = JSON.stringify(body);
    expect(json).not.toMatch(/hunter2|admin:|temporal\.internal|10\.0\.0\.9/);
  });

  it('never leaks secrets or connection strings', async () => {
    const health = JSON.stringify((await operator.agent.get('/api/v1/system/health').expect(200)).body);
    const info = JSON.stringify((await operator.agent.get('/api/v1/system/info').expect(200)).body);
    for (const json of [health, info]) {
      expect(json).not.toMatch(/postgres(ql)?:\/\/|forgeops-test-only|password|secret|\.pem|127\.0\.0\.1:\d+/i);
    }
  });

  it('returns safe environment info with an explicit local-development note', async () => {
    const res = await operator.agent.get('/api/v1/system/info').expect(200);
    expect(res.body).toEqual({
      version: '9.9.9',
      commit: 'abc1234',
      nodeVersion: process.version,
      environment: 'test',
      registryVersion: REGISTRY_VERSION,
      temporalNamespace: 'forgeops-test',
      deploymentNote: expect.stringMatching(/local development setup.*production hosting is unresolved/i),
    });
  });

  it('requires authentication; the public liveness probe stays minimal', async () => {
    await request(ctx.app.getHttpServer()).get('/api/v1/system/health').expect(401);
    await request(ctx.app.getHttpServer()).get('/api/v1/system/info').expect(401);
    const live = await request(ctx.app.getHttpServer()).get('/api/v1/health').expect(200);
    expect(live.body).toEqual({ status: 'ok' });
  });

  it('public readiness is 200 only when PostgreSQL and Temporal are both reachable, with no details', async () => {
    const ready = await request(ctx.app.getHttpServer()).get('/api/v1/ready').expect(200);
    expect(ready.body).toEqual({ status: 'ready' });

    const checkedAt = new Date().toISOString();
    gateway.health = [
      { name: 'temporal', status: 'down', detail: 'cannot reach http://admin:hunter2@temporal.internal:7233', latencyMs: null, checkedAt },
      { name: 'control-plane-worker', status: 'unknown', detail: 'n/a', latencyMs: null, checkedAt },
    ];
    const down = await request(ctx.app.getHttpServer()).get('/api/v1/ready').expect(503);
    expect(down.body).toEqual({ status: 'not_ready' });

    gateway.health = new Error('boom at temporal://user:pw@10.0.0.9:7233');
    const failed = await request(ctx.app.getHttpServer()).get('/api/v1/ready').expect(503);
    expect(failed.body).toEqual({ status: 'not_ready' });
    expect(JSON.stringify(failed.body)).not.toMatch(/hunter2|10\.0\.0\.9|temporal/);
  });
});

describe('System health with an unreachable Worker Runtime and the placeholder Temporal gateway', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    // Port 9 (discard) on loopback is not listening: connection refused. No gateway override: the real
    // TemporalClientGateway registration is used.
    ctx = await startTestApp({ WORKER_RUNTIME_URL: 'http://127.0.0.1:9' });
    await resetDatabase(ctx.pool);
    await createUser(ctx.pool, { email: 'owner@example.test', role: 'OWNER' });
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('is degraded with the Worker Runtime down', async () => {
    const owner = await login(ctx.app, 'owner@example.test');
    const body = (await owner.agent.get('/api/v1/system/health').expect(200)).body as SystemHealthDto;
    expect(body.status).toBe('degraded');
    const c = byName(body);
    expect(c['worker-runtime']).toMatchObject({ status: 'down', latencyMs: null });
    expect(c['worker-runtime']!.detail).not.toContain('127.0.0.1');
    expect(c.database!.status).toBe('up');
    expect(['up', 'down', 'unknown']).toContain(c.temporal!.status);
  });
});
