import { sql } from 'drizzle-orm';
import type { Pool, PoolClient } from 'pg';
import { createDatabase, type Tx } from './database.module';

/**
 * Time limits for one bounded write transaction. Server-side limits are set with `set_config(..., true)`
 * (SET LOCAL): they end with the transaction and never change the shared pool or other sessions.
 */
export interface WriteBounds {
  /** Hard client-side limit for the whole operation, pool acquisition included. */
  deadlineMs: number;
  /** PostgreSQL `statement_timeout` for each statement in the transaction. */
  statementTimeoutMs: number;
  /** PostgreSQL `lock_timeout` for each lock wait (for example the execution row lock). */
  lockTimeoutMs: number;
  /**
   * PostgreSQL `idle_in_transaction_session_timeout`: the server ends the session if the client goes silent
   * mid-transaction (a backstop for a client that froze; keep it above `deadlineMs`, which normally ends first).
   */
  idleInTransactionTimeoutMs: number;
}

/**
 * Bounds for the writes the Control Plane Worker's dispatch activity makes after a job may have run (recording the
 * verified result, appending a step log line, writing the invalid-result audit event). The deadline must stay
 * below `DISPATCH_PERSISTENCE_DEADLINE_MS` in the dispatch activity, which in turn stays inside the activity's
 * start-to-close margin (checked by unit tests).
 */
export const CONTROL_PLANE_WRITE_BOUNDS: WriteBounds = {
  deadlineMs: 8_000,
  statementTimeoutMs: 4_000,
  lockTimeoutMs: 2_000,
  idleInTransactionTimeoutMs: 10_000,
};

/**
 * The bounded transaction did not finish before its deadline. Its outcome is atomic (committed whole or not at
 * all) but unknown to the caller: the timeout does not prove a rollback.
 */
export class PersistenceTimeoutError extends Error {
  constructor() {
    super('Database write did not finish before its deadline');
    this.name = 'PersistenceTimeoutError';
  }
}

/**
 * Runs `fn` in one transaction on a client taken from `pool`, with SET LOCAL statement, lock and
 * idle-in-transaction timeouts, and a hard client-side deadline that also covers waiting for a pool client.
 *
 * On the deadline the promise rejects with `PersistenceTimeoutError` and the client is released WITH an error,
 * so the pool destroys it instead of reusing it: the connection is closed, the client sends no further statement,
 * and nothing continues on a client that other work could pick up.
 *
 * The deadline does not prove a rollback. A COMMIT sent before it can still complete on the server after it; a
 * statement already running continues on the server until its statement or lock timeout, and the server then
 * rolls back an uncommitted transaction when it sees the closed connection; after a network interruption the
 * server may not see the close, and ends the session only at its idle-in-transaction timeout. Callers must
 * therefore be idempotent, as first-wins `recordStepResult` is.
 */
export async function boundedTransaction<T>(pool: Pool, bounds: WriteBounds, fn: (tx: Tx) => Promise<T>): Promise<T> {
  let timedOut = false;
  let client: PoolClient | undefined;
  let released = false;
  // A checked-out pg client has no 'error' listener (the pool removes its idle listener), so a connection error
  // between statements would be an unhandled 'error' event. Queries in flight still reject with the error.
  const onClientError = (): void => undefined;
  const release = (err?: Error): void => {
    if (!client || released) return;
    released = true;
    if (err) {
      client.release(err); // destroyed by the pool; keep our listener for errors during teardown
    } else {
      client.removeListener('error', onClientError);
      client.release();
    }
  };

  const work = (async () => {
    const acquired = await pool.connect();
    if (timedOut) {
      // The deadline passed while waiting for a client: give it back unused.
      acquired.release();
      throw new PersistenceTimeoutError();
    }
    client = acquired;
    acquired.on('error', onClientError);
    const db = createDatabase(acquired);
    const result = await db.transaction(async (tx) => {
      await tx.execute(
        sql`select set_config('statement_timeout', ${String(bounds.statementTimeoutMs)}, true),
                   set_config('lock_timeout', ${String(bounds.lockTimeoutMs)}, true),
                   set_config('idle_in_transaction_session_timeout', ${String(bounds.idleInTransactionTimeoutMs)}, true)`,
      );
      return fn(tx);
    });
    return result;
  })();

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      release(new PersistenceTimeoutError()); // destroy the connection: no silent continuation on a pooled client
      reject(new PersistenceTimeoutError());
    }, bounds.deadlineMs);
  });

  try {
    const result = await Promise.race([work, deadline]);
    release();
    return result;
  } catch (err) {
    // A database error (not the deadline): the client is still usable unless the driver marked it broken,
    // which the pool checks on release.
    if (!timedOut) release();
    throw err;
  } finally {
    clearTimeout(timer);
    // After the deadline the abandoned work settles on its own (usually "Connection terminated"); never unhandled.
    work.catch(() => undefined);
  }
}
