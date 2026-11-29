import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';

const MIGRATIONS = path.resolve(__dirname, '../../drizzle');

/**
 * Applies the reviewed SQL migrations to a brand-new database in the test container and checks the result.
 * Guards against drift between the module schemas (used by the other tests) and the migration files.
 */
describe('database migrations', () => {
  let url: string;
  let pool: Pool;

  beforeAll(async () => {
    const admin = new Client({ connectionString: inject('databaseUrl') });
    await admin.connect();
    await admin.query('DROP DATABASE IF EXISTS forgeops_migration_check');
    await admin.query('CREATE DATABASE forgeops_migration_check');
    await admin.end();
    const u = new URL(inject('databaseUrl'));
    u.pathname = '/forgeops_migration_check';
    url = u.toString();
    pool = new Pool({ connectionString: url, max: 1 });
  });
  afterAll(async () => {
    await pool.end();
  });

  it('applies cleanly to an empty database and is idempotent', async () => {
    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS });
    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS });
    const { rows } = await pool.query<{ tablename: string }>(`select tablename from pg_tables where schemaname = 'public' order by tablename`);
    expect(rows.map((r) => r.tablename)).toEqual([
      'approval_requests',
      'audit_events',
      'execution_logs',
      'execution_step_results',
      'execution_steps',
      'executions',
      'notifications',
      'projects',
      'sessions',
      'users',
      'workflow_versions',
      'workflows',
    ]);
  });

  it('produces the same columns as the module schemas used by the other tests', async () => {
    const reference = new Client({ connectionString: inject('databaseUrl') });
    await reference.connect();
    const q = `select table_name, column_name, data_type, is_nullable from information_schema.columns
               where table_schema = 'public' order by table_name, column_name`;
    const expected = (await reference.query(q)).rows;
    await reference.end();
    const actual = (await pool.query(q)).rows;
    expect(actual).toEqual(expected);
  });

  it('installs the append-only and immutability guards', async () => {
    await pool.query(`insert into audit_events (action, target_type) values ('test.event', 'test')`);
    await expect(pool.query(`update audit_events set action = 'changed'`)).rejects.toThrow(/append-only/);
    await expect(pool.query(`delete from audit_events`)).rejects.toThrow(/append-only/);

    const { rows } = await pool.query<{ id: string }>(
      `insert into workflows (name, created_by) values ('wf', gen_random_uuid()) returning id`,
    );
    await pool.query(
      `insert into workflow_versions (workflow_id, status, version_number, definition, registry_version, created_by, published_at)
       values ($1, 'PUBLISHED', 1, '{"steps":[]}', 'r1', gen_random_uuid(), now())`,
      [rows[0]!.id],
    );
    await expect(pool.query(`update workflow_versions set definition = '{"steps":[1]}'`)).rejects.toThrow(/immutable/);
  });
});
