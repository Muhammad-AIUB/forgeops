import { sql } from 'drizzle-orm';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { boundedTransaction, PersistenceTimeoutError, type WriteBounds } from '../../src/common/database/bounded-transaction';

/**
 * Real PostgreSQL 16 (Testcontainers) checks of the bounds used for the dispatch activity's writes (Medium-1 hang
 * gap): statement and lock waits end on the server, a stalled client is cut off by the hard deadline (its
 * transaction is rolled back and its connection is not reused), waiting for a pool client is bounded, and the
 * SET LOCAL settings do not leak into the shared pool.
 */
const BOUNDS: WriteBounds = { deadlineMs: 1_500, statementTimeoutMs: 600, lockTimeoutMs: 300, idleInTransactionTimeoutMs: 5_000 };
const PROBE = 'bounded_tx_probe';

let admin: Pool;

beforeAll(async () => {
  admin = new Pool({ connectionString: inject('databaseUrl'), max: 2 });
  await admin.query(`create table if not exists ${PROBE} (id text primary key)`);
});

afterAll(async () => {
  await admin.query(`drop table if exists ${PROBE}`);
  await admin.end();
});

beforeEach(async () => {
  await admin.query(`truncate ${PROBE}`);
});

async function probeIds(): Promise<string[]> {
  const { rows } = await admin.query<{ id: string }>(`select id from ${PROBE} order by id`);
  return rows.map((r) => r.id);
}

async function within<T>(ms: number, p: Promise<T>): Promise<{ elapsed: number; outcome: T | unknown }> {
  const started = Date.now();
  const outcome = await p.then(
    (v) => v,
    (e: unknown) => e,
  );
  const elapsed = Date.now() - started;
  expect(elapsed).toBeLessThan(ms);
  return { elapsed, outcome };
}

describe('boundedTransaction (real PostgreSQL)', () => {
  it('commits normally and returns its client to the pool for reuse', async () => {
    const pool = new Pool({ connectionString: inject('databaseUrl'), max: 1 });
    try {
      await boundedTransaction(pool, BOUNDS, (tx) => tx.execute(sql.raw(`insert into ${PROBE} values ('ok')`)));
      expect(await probeIds()).toEqual(['ok']);
      expect(pool.totalCount).toBe(1);
      expect(pool.idleCount).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it('SET LOCAL does not leak: the same pooled connection is back to the server defaults afterwards', async () => {
    const pool = new Pool({ connectionString: inject('databaseUrl'), max: 1 });
    try {
      const inside = await boundedTransaction(pool, BOUNDS, async (tx) => {
        const r = await tx.execute(sql`select current_setting('statement_timeout') as s, current_setting('lock_timeout') as l`);
        return r.rows[0];
      });
      expect(inside).toEqual({ s: '600ms', l: '300ms' });
      const { rows } = await pool.query(`select current_setting('statement_timeout') as s, current_setting('lock_timeout') as l`);
      expect(rows[0]).toEqual({ s: '0', l: '0' });
    } finally {
      await pool.end();
    }
  });

  it('a statement that runs too long is cancelled by the server; nothing is committed', async () => {
    const pool = new Pool({ connectionString: inject('databaseUrl'), max: 1 });
    try {
      const { outcome } = await within(
        1_400, // before the 1.5 s deadline: the server's statement_timeout ended it
        boundedTransaction(pool, BOUNDS, async (tx) => {
          await tx.execute(sql.raw(`insert into ${PROBE} values ('before-sleep')`));
          await tx.execute(sql`select pg_sleep(5)`);
        }),
      );
      expect(outcome).toMatchObject({ cause: { code: '57014' } }); // query_canceled (statement timeout)
      expect(await probeIds()).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it('a lock wait is ended by lock_timeout; nothing is committed and the lock holder is unaffected', async () => {
    await admin.query(`insert into ${PROBE} values ('row')`);
    const holder: PoolClient = await admin.connect();
    const pool = new Pool({ connectionString: inject('databaseUrl'), max: 1 });
    try {
      await holder.query('begin');
      await holder.query(`select id from ${PROBE} where id = 'row' for update`);
      const { outcome } = await within(
        1_400,
        boundedTransaction(pool, BOUNDS, async (tx) => {
          await tx.execute(sql.raw(`insert into ${PROBE} values ('waiter')`));
          await tx.execute(sql.raw(`select id from ${PROBE} where id = 'row' for update`));
        }),
      );
      expect(outcome).toMatchObject({ cause: { code: '55P03' } }); // lock_not_available
      await holder.query('commit');
      expect(await probeIds()).toEqual(['row']);
    } finally {
      await holder.query('rollback').catch(() => undefined); // never return a client with an open transaction
      holder.release();
      await pool.end();
    }
  });

  it('a client that stalls mid-transaction is cut off by the deadline: rolled back, connection destroyed, not reused', async () => {
    const pool = new Pool({ connectionString: inject('databaseUrl'), max: 1 });
    try {
      let backendPid = 0;
      const { outcome } = await within(
        3_000,
        boundedTransaction(pool, BOUNDS, async (tx) => {
          backendPid = Number((await tx.execute(sql`select pg_backend_pid() as pid`)).rows[0]!.pid);
          await tx.execute(sql.raw(`insert into ${PROBE} values ('stalled')`));
          await new Promise(() => undefined); // the client never sends COMMIT (a hung caller or a stalled network)
        }),
      );
      expect(outcome).toBeInstanceOf(PersistenceTimeoutError);
      // The server sees the connection close and rolls the open transaction back.
      const deadline = Date.now() + 5_000;
      while ((await admin.query('select 1 from pg_stat_activity where pid = $1', [backendPid])).rowCount !== 0) {
        if (Date.now() > deadline) throw new Error('the timed-out backend is still connected');
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(await probeIds()).toEqual([]);
      // The destroyed client is not handed out again: the next transaction gets a new backend.
      const next = await boundedTransaction(pool, BOUNDS, async (tx) => Number((await tx.execute(sql`select pg_backend_pid() as pid`)).rows[0]!.pid));
      expect(next).not.toBe(backendPid);
    } finally {
      await pool.end();
    }
  });

  it('waiting for a pool client is bounded by the deadline, and a client acquired too late is given back unused', async () => {
    const pool = new Pool({ connectionString: inject('databaseUrl'), max: 1, connectionTimeoutMillis: 10_000 });
    const busy = await pool.connect(); // the only client is taken
    try {
      const { outcome } = await within(
        3_000,
        boundedTransaction(pool, BOUNDS, (tx) => tx.execute(sql.raw(`insert into ${PROBE} values ('queued')`))),
      );
      expect(outcome).toBeInstanceOf(PersistenceTimeoutError);
    } finally {
      busy.release();
    }
    await new Promise((r) => setTimeout(r, 200));
    expect(pool.waitingCount).toBe(0);
    expect(pool.idleCount).toBe(1); // handed back unused, not leaked
    expect(await probeIds()).toEqual([]);
    await pool.end();
  });
});
