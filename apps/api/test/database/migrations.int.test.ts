import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

  it('stores only known approval signal error codes (L4.3)', async () => {
    const { rows } = await pool.query<{ id: string; signal_last_error: string | null }>(
      `insert into approval_requests (execution_id, workflow_id, workflow_name, version_number, step_id, step_name, activity_type, risk, simulated, step_inputs, requested_by, expires_at)
       values (gen_random_uuid(), gen_random_uuid(), 'wf', 1, 's', 'S', 'core.log-message', 'low', true, '{}', gen_random_uuid(), now())
       returning id, signal_last_error`,
    );
    expect(rows[0]!.signal_last_error).toBeNull();
    for (const code of ['TEMPORAL_UNAVAILABLE', 'WORKFLOW_UNAVAILABLE', 'EXECUTION_NOT_FOUND', 'UNKNOWN']) {
      await pool.query(`update approval_requests set signal_last_error = $2 where id = $1`, [rows[0]!.id, code]);
    }
    await expect(
      pool.query(`update approval_requests set signal_last_error = 'connect ECONNREFUSED 10.0.0.5:7233' where id = $1`, [rows[0]!.id]),
    ).rejects.toThrow(/approval_requests_signal_last_error_check/);
  });

  it('enforces positive draft revisions on a fresh database', async () => {
    const { rows } = await pool.query<{ id: string }>(`insert into workflows (name, created_by) values ('rev', gen_random_uuid()) returning id`);
    const draft = await pool.query<{ revision: number }>(
      `insert into workflow_versions (workflow_id, status, definition, created_by) values ($1, 'DRAFT', '{"steps":[]}', gen_random_uuid()) returning revision`,
      [rows[0]!.id],
    );
    expect(draft.rows[0]!.revision).toBe(1);
    await expect(pool.query(`update workflow_versions set revision = 0 where workflow_id = $1`, [rows[0]!.id])).rejects.toThrow(/workflow_versions_revision_check/);
    await expect(pool.query(`update workflow_versions set revision = null where workflow_id = $1`, [rows[0]!.id])).rejects.toThrow(/null/);
  });
});

/**
 * Upgrade path: a database created by the migrations before 0002 (draft revisions), holding drafts and
 * published versions, is upgraded by the current migration folder. Uses a copy of the earlier migrations
 * only; the historical files themselves are read, never changed.
 */
describe('draft revision migration on an existing database', () => {
  const OLD_TAGS = ['0000_initial_schema', '0001_db_guards'];
  let pool: Pool;
  let oldFolder: string;

  beforeAll(async () => {
    const admin = new Client({ connectionString: inject('databaseUrl') });
    await admin.connect();
    await admin.query('DROP DATABASE IF EXISTS forgeops_migration_upgrade');
    await admin.query('CREATE DATABASE forgeops_migration_upgrade');
    await admin.end();
    const u = new URL(inject('databaseUrl'));
    u.pathname = '/forgeops_migration_upgrade';
    pool = new Pool({ connectionString: u.toString(), max: 1 });

    oldFolder = mkdtempSync(path.join(tmpdir(), 'forgeops-migrations-'));
    mkdirSync(path.join(oldFolder, 'meta'));
    for (const tag of OLD_TAGS) copyFileSync(path.join(MIGRATIONS, `${tag}.sql`), path.join(oldFolder, `${tag}.sql`));
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ tag: string }> };
    journal.entries = journal.entries.filter((e) => OLD_TAGS.includes(e.tag));
    writeFileSync(path.join(oldFolder, 'meta/_journal.json'), JSON.stringify(journal));
  });
  afterAll(async () => {
    await pool.end();
    rmSync(oldFolder, { recursive: true, force: true });
  });

  it('gives existing drafts and published versions revision 1 and then enforces the constraint', async () => {
    await migrate(drizzle(pool), { migrationsFolder: oldFolder });
    const before = await pool.query(`select 1 from information_schema.columns where table_name = 'workflow_versions' and column_name = 'revision'`);
    expect(before.rowCount).toBe(0);

    const { rows } = await pool.query<{ id: string }>(`insert into workflows (name, created_by) values ('legacy', gen_random_uuid()) returning id`);
    const wf = rows[0]!.id;
    await pool.query(
      `insert into workflow_versions (workflow_id, status, version_number, definition, registry_version, created_by, published_at)
       values ($1, 'PUBLISHED', 1, '{"steps":[]}', 'r1', gen_random_uuid(), now())`,
      [wf],
    );
    await pool.query(`insert into workflow_versions (workflow_id, status, definition, created_by) values ($1, 'DRAFT', '{"steps":[]}', gen_random_uuid())`, [wf]);

    // Upgrade with the real migration folder: 0002 and later are pending. Adding the column does not fire the
    // published-version immutability trigger.
    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS });
    const after = await pool.query<{ status: string; revision: number }>(
      `select status, revision from workflow_versions where workflow_id = $1 order by status`,
      [wf],
    );
    expect(after.rows).toEqual([
      { status: 'DRAFT', revision: 1 },
      { status: 'PUBLISHED', revision: 1 },
    ]);

    await expect(pool.query(`update workflow_versions set revision = 0 where status = 'DRAFT'`)).rejects.toThrow(/workflow_versions_revision_check/);
    await expect(pool.query(`update workflow_versions set revision = -5 where status = 'DRAFT'`)).rejects.toThrow(/workflow_versions_revision_check/);
    // The upgraded draft still saves normally under the new rules.
    await pool.query(`update workflow_versions set revision = revision + 1 where status = 'DRAFT'`);
    expect((await pool.query(`select revision from workflow_versions where status = 'DRAFT'`)).rows[0].revision).toBe(2);
    // Published rows stay immutable after the upgrade.
    await expect(pool.query(`update workflow_versions set revision = 2 where status = 'PUBLISHED'`)).rejects.toThrow(/immutable/);
  });
});

/** A new, empty database in the test container. */
async function freshDatabase(name: string): Promise<Pool> {
  const admin = new Client({ connectionString: inject('databaseUrl') });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const u = new URL(inject('databaseUrl'));
  u.pathname = `/${name}`;
  return new Pool({ connectionString: u.toString(), max: 1 });
}

/** A temporary migrations folder holding copies of the given historical migrations (never modified). */
function migrationsUpTo(tags: string[]): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'forgeops-migrations-'));
  mkdirSync(path.join(folder, 'meta'));
  for (const tag of tags) copyFileSync(path.join(MIGRATIONS, `${tag}.sql`), path.join(folder, `${tag}.sql`));
  const journal = JSON.parse(readFileSync(path.join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ tag: string }> };
  journal.entries = journal.entries.filter((e) => tags.includes(e.tag));
  writeFileSync(path.join(folder, 'meta/_journal.json'), JSON.stringify(journal));
  return folder;
}

/**
 * Upgrade path for 0003 (approval decision signal outbox, security review L4): decisions recorded before it
 * were signalled inside their transaction, so they must not be redelivered after the upgrade.
 */
describe('approval signal outbox migration on an existing database', () => {
  let pool: Pool;
  let oldFolder: string;

  beforeAll(async () => {
    pool = await freshDatabase('forgeops_migration_upgrade_0003');
    oldFolder = migrationsUpTo(['0000_initial_schema', '0001_db_guards', '0002_draft_revision']);
  });
  afterAll(async () => {
    await pool.end();
    rmSync(oldFolder, { recursive: true, force: true });
  });

  it('marks earlier decisions as delivered, leaves the rest undelivered and enforces a named decider', async () => {
    await migrate(drizzle(pool), { migrationsFolder: oldFolder });
    const insert = (status: string, decided: boolean) =>
      pool.query<{ id: string }>(
        `insert into approval_requests (execution_id, workflow_id, workflow_name, version_number, step_id, step_name, activity_type,
           risk, simulated, step_inputs, requested_by, expires_at, status, decided_by, decided_at)
         values (gen_random_uuid(), gen_random_uuid(), 'wf', 1, 'deploy', 'Deploy', 'release.simulated-deploy', 'high', true, '{}',
           gen_random_uuid(), now() + interval '1 hour', $1, $2, $3) returning id`,
        [status, decided ? '00000000-0000-4000-8000-000000000001' : null, decided || status !== 'PENDING' ? new Date('2026-11-01T10:00:00Z') : null],
      );
    for (const [status, decided] of [['PENDING', false], ['APPROVED', true], ['REJECTED', true], ['EXPIRED', false], ['CANCELLED', false]] as const) {
      await insert(status, decided);
    }

    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS });
    const { rows } = await pool.query(
      `select status, signal_delivered_at = decided_at as delivered_at_decision, signal_delivered_at is null as undelivered, signal_attempts
       from approval_requests order by status`,
    );
    expect(rows).toEqual([
      { status: 'APPROVED', delivered_at_decision: true, undelivered: false, signal_attempts: 0 },
      { status: 'CANCELLED', delivered_at_decision: null, undelivered: true, signal_attempts: 0 },
      { status: 'EXPIRED', delivered_at_decision: null, undelivered: true, signal_attempts: 0 },
      { status: 'PENDING', delivered_at_decision: null, undelivered: true, signal_attempts: 0 },
      { status: 'REJECTED', delivered_at_decision: true, undelivered: false, signal_attempts: 0 },
    ]);
    // Nothing from before the upgrade is in the redelivery scan.
    const pending = await pool.query(
      `select count(*)::int as n from approval_requests where status in ('APPROVED', 'REJECTED') and signal_delivered_at is null`,
    );
    expect(pending.rows[0].n).toBe(0);
    await expect(pool.query(`update approval_requests set status = 'APPROVED' where status = 'PENDING'`)).rejects.toThrow(
      /approval_requests_decided_by_check/,
    );
    const index = await pool.query(`select 1 from pg_indexes where indexname = 'approval_requests_signal_pending_idx'`);
    expect(index.rowCount).toBe(1);
  });
});
