import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { Client } from 'pg';
import type { TestProject } from 'vitest/node';
import * as schema from '../../src/common/database/schema';
import { AUDIT_APPEND_ONLY_SQL, WORKFLOW_VERSION_IMMUTABLE_SQL } from '../../src/common/database/append-only.sql';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

let container: StartedPostgreSqlContainer | undefined;

/**
 * Starts one isolated PostgreSQL 16 container for the integration run (ADR-018, spike S0 setup:
 * Rancher Desktop dockerd; on Windows set DOCKER_HOST=npipe:////./pipe/docker_engine in the shell).
 * Never points at a shared or production database.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  container = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('forgeops_test')
    .withUsername('forgeops')
    .withPassword('forgeops-test-only')
    .start();
  const url = container.getConnectionUri();

  const statements = await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema as Record<string, unknown>));
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    for (const statement of statements) await client.query(statement);
    await client.query(AUDIT_APPEND_ONLY_SQL);
    await client.query(WORKFLOW_VERSION_IMMUTABLE_SQL);
  } finally {
    await client.end();
  }

  project.provide('databaseUrl', url);
  return async () => {
    await container?.stop();
  };
}
