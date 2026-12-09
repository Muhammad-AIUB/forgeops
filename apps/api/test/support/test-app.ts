import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Algorithm, hash } from '@node-rs/argon2';
import { Pool } from 'pg';
import request from 'supertest';
import type TestAgent from 'supertest/lib/agent';
import { inject } from 'vitest';
import { CSRF_HEADER, type MeDto, type Role } from '@forgeops/contracts';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/bootstrap';
import { loadConfig, type AppConfig } from '../../src/common/config/config';

export const TEST_PASSWORD = 'correct-horse-battery-staple';

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: inject('databaseUrl'),
    TEMPORAL_ENABLED: 'false',
    LOGIN_RATE_LIMIT_PER_MINUTE: '1000',
    // ADR-026 §8 public invitation limits; throttling tests set the production defaults explicitly.
    INVITATION_RATE_LIMIT_PER_MINUTE: '1000',
    INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES: '1000',
    ...overrides,
  });
}

export interface TestContext {
  app: INestApplication;
  pool: Pool;
  close: () => Promise<void>;
}

export interface ProviderOverride {
  provide: unknown;
  useValue: unknown;
}

/**
 * Boots the real application (same module graph and HTTP pipeline as production) against the test
 * container. `providers` replaces injectables, e.g. a fake TemporalGateway for API-only tests.
 */
export async function startTestApp(overrides: Record<string, string> = {}, providers: ProviderOverride[] = []): Promise<TestContext> {
  const config = testConfig(overrides);
  let builder = Test.createTestingModule({ imports: [AppModule.forRoot(config)] });
  for (const p of providers) builder = builder.overrideProvider(p.provide as never).useValue(p.useValue);
  const moduleRef = await builder.compile();
  const app = configureApp(moduleRef.createNestApplication<NestExpressApplication>({ bufferLogs: true, bodyParser: false }));
  await app.init();
  const pool = new Pool({ connectionString: config.DATABASE_URL, max: 2 });
  return {
    app,
    pool,
    close: async () => {
      await app.close();
      await pool.end();
    },
  };
}

/** Removes all rows between test files. TRUNCATE bypasses the audit append-only row trigger by design. */
export async function resetDatabase(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ tablename: string }>(
    `select tablename from pg_tables where schemaname = 'public'`,
  );
  if (rows.length === 0) return;
  await pool.query(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
}

let hashCache: string | undefined;

/** Workspace every fixture user joins unless the test names another one (the pre-signup shared workspace). */
export const TEST_WORKSPACE_ID = '00000000-0000-4000-8000-00000000a001';

/** Creates a workspace directly (test fixture only); with an id, creating it again is a no-op. */
export async function createWorkspace(pool: Pool, input: { id?: string; name?: string } = {}): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `insert into workspaces (id, name) values (coalesce($1::uuid, gen_random_uuid()), $2)
     on conflict (id) do update set name = workspaces.name returning id`,
    [input.id ?? null, input.name ?? 'Test workspace'],
  );
  return rows[0]!.id;
}

/** Inserts a user directly (test fixture only). All fixture users share TEST_PASSWORD and, by default, TEST_WORKSPACE_ID. */
export async function createUser(
  pool: Pool,
  input: { email: string; role: Role; displayName?: string; active?: boolean; workspaceId?: string },
): Promise<{ id: string; email: string; workspaceId: string }> {
  hashCache ??= await hash(TEST_PASSWORD, { algorithm: Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  const workspaceId = input.workspaceId ?? (await createWorkspace(pool, { id: TEST_WORKSPACE_ID }));
  const { rows } = await pool.query<{ id: string }>(
    `insert into users (email, display_name, password_hash, role, active, workspace_id) values ($1, $2, $3, $4, $5, $6) returning id`,
    [input.email.toLowerCase(), input.displayName ?? input.email.split('@')[0], hashCache, input.role, input.active ?? true, workspaceId],
  );
  return { id: rows[0]!.id, email: input.email.toLowerCase(), workspaceId };
}

export interface Session {
  agent: TestAgent;
  csrf: string;
  me: MeDto;
}

/** Returns a cookie-keeping agent with a CSRF token, logged in as the given user. */
export async function login(app: INestApplication, email: string, password = TEST_PASSWORD): Promise<Session> {
  const agent = request.agent(app.getHttpServer());
  const csrfRes = await agent.get('/api/v1/auth/csrf').expect(200);
  const csrf = (csrfRes.body as { csrfToken: string }).csrfToken;
  const res = await agent.post('/api/v1/auth/login').set(CSRF_HEADER, csrf).send({ email, password });
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { agent, csrf, me: res.body as MeDto };
}

/** Anonymous agent that already holds a CSRF token. */
export async function anonymous(app: INestApplication): Promise<{ agent: TestAgent; csrf: string }> {
  const agent = request.agent(app.getHttpServer());
  const csrfRes = await agent.get('/api/v1/auth/csrf').expect(200);
  return { agent, csrf: (csrfRes.body as { csrfToken: string }).csrfToken };
}
