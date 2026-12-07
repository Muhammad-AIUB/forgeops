import 'reflect-metadata';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { attachDatabasePool, waitUntil } from '@vercel/functions';
import type { Pool } from 'pg';
import type { ApiErrorBody } from '@forgeops/contracts';
import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { loadConfig } from './common/config/config';
import { PG_POOL } from './common/database/database.module';
import { ApprovalsService } from './modules/approvals/approvals.service';
import { restoreApiUrl } from './vercel-routing';

/**
 * Vercel Function entry point for the HTTP API (not the Control Plane Worker).
 *
 * What this file is: a composition root like `main.ts`. It builds the same module graph (`AppModule`) and the
 * same HTTP pipeline (`configureApp`: body limit, cookies, security headers, trust proxy, global prefix), then
 * calls `init()` instead of `listen()` and hands each request to the Express instance underneath Nest.
 * Authentication, cookies, CSRF, RBAC, validation and the API contracts are untouched.
 *
 * What it deliberately does not do: start a Temporal Worker, run the redelivery tick, or import anything from
 * `orchestration/worker/` (ADR-021: the Control Plane Worker is a separate long-running process; a request-scoped
 * function cannot host a Temporal poller). `vercel.test.ts` enforces that on the import graph. The API is a
 * Temporal *client* only, as in every other deployment.
 *
 * Instance lifecycle (Fluid compute reuses an instance for many requests):
 *  - Nest is initialised once per instance, on the first request, and the promise is cached. A failed
 *    initialisation is not cached, so the next request retries instead of the instance staying broken.
 *  - The PostgreSQL pool lives for the life of the instance. `attachDatabasePool` lets Vercel keep the function
 *    alive until idle connections are released, so a suspended instance does not leak connections.
 *  - The approval signal attempt that `decide` starts after commit is a latency optimisation only (correctness
 *    rests on the outbox). It is kept alive with `waitUntil` for a bounded time so a frozen instance does not cut
 *    it short; if it is cut short anyway, the outbox redelivers it.
 */

/** Connect (5 s) + signal deadline (5 s) of one attempt, plus margin. Keeps `waitUntil` bounded. */
export const DEFAULT_SETTLE_BUDGET_MS = 12_000;

type NodeHandler = (req: IncomingMessage, res: ServerResponse) => void;

/** The function handler plus `close`, which tears the instance down (used by tests; Vercel never calls it). */
export type VercelHandler = NodeHandler & { close(): Promise<void> };

export interface VercelRuntime {
  /** Keeps the function instance alive until the promise settles. A no-op outside Vercel. */
  waitUntil(promise: Promise<unknown>): void;
  /** Releases idle pool connections before the instance is suspended. A no-op outside Vercel. */
  attachDatabasePool(pool: Pool): void;
}

const vercelRuntime: VercelRuntime = {
  waitUntil: (promise) => waitUntil(promise),
  attachDatabasePool: (pool) => attachDatabasePool(pool),
};

export interface VercelHandlerOptions {
  /** Upper bound for how long `waitUntil` holds the instance for post-commit signal attempts. */
  settleBudgetMs?: number;
}

interface InstanceState {
  express: NodeHandler;
  approvals: ApprovalsService;
}

/**
 * Builds the function handler. `runtime` and `env` are injectable for tests; the exported `handler` uses
 * Vercel's runtime and `process.env`. Nothing runs until the first request.
 */
export function createVercelHandler(
  runtime: VercelRuntime = vercelRuntime,
  env: NodeJS.ProcessEnv = process.env,
  options: VercelHandlerOptions = {},
): VercelHandler {
  const settleBudgetMs = options.settleBudgetMs ?? DEFAULT_SETTLE_BUDGET_MS;
  let instance: Promise<InstanceState> | undefined;
  let application: NestExpressApplication | undefined;

  async function initialise(): Promise<InstanceState> {
    const config = loadConfig(env);
    // abortOnError:false — a failed start must reject (and be retried) rather than call process.exit(1),
    // which would take the whole function instance, and every request in flight on it, down.
    const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), {
      bufferLogs: true,
      bodyParser: false,
      abortOnError: false,
    });
    try {
      configureApp(app);
      await app.init();
      // `bufferLogs` queues every Nest Logger call until the buffer is flushed, and Nest flushes it only inside
      // `listen()`, which a function never calls. Without this, start-up logs and every later application log
      // (the exception filter's "Unhandled error" included) would stay in memory and never be written.
      app.flushLogs();
      const pool = app.get<Pool>(PG_POOL, { strict: false });
      // An idle client that the server drops (Neon scale-to-zero, a pooler restart) emits 'error' on the pool;
      // unhandled, that would crash the instance.
      const logger = new Logger('VercelEntry');
      pool.on('error', (err) => logger.warn({ err: err instanceof Error ? err.message : 'pool error' }, 'Idle database client error'));
      runtime.attachDatabasePool(pool);
      application = app;
      return {
        express: app.getHttpAdapter().getInstance() as NodeHandler,
        approvals: app.get(ApprovalsService, { strict: false }),
      };
    } catch (err) {
      await app.close().catch(() => undefined);
      throw err;
    }
  }

  function getInstance(): Promise<InstanceState> {
    instance ??= initialise().catch((err: unknown) => {
      instance = undefined;
      throw err;
    });
    return instance;
  }

  const handler: NodeHandler = (req, res) => {
    void serve(req, res);
  };
  return Object.assign(handler, {
    async close(): Promise<void> {
      const pending = instance;
      instance = undefined;
      await pending?.catch(() => undefined);
      await application?.close();
      application = undefined;
    },
  });

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Undo the vercel.json rewrite (see vercel-routing.ts) before Express copies `req.url` into `originalUrl`.
    req.url = restoreApiUrl(req.url ?? '/');
    let state: InstanceState;
    try {
      state = await getInstance();
    } catch (err) {
      // loadConfig reports field names only, never values; any other start-up error is logged by message only.
      console.error('API failed to initialise:', err instanceof Error ? err.message : 'unknown error');
      sendUnavailable(res);
      return;
    }
    runtime.waitUntil(responseClosed(res).then(() => settleSignalDeliveries(state.approvals, settleBudgetMs)));
    state.express(req, res);
  }
}

/** Resolves when the response has been sent (or the connection dropped). */
function responseClosed(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    if (res.writableFinished || res.destroyed) {
      resolve();
      return;
    }
    res.once('close', () => resolve());
  });
}

/** Waits (bounded) for the post-commit approval signal attempts that the request started. Never rejects. */
async function settleSignalDeliveries(approvals: ApprovalsService, budgetMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const budget = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, budgetMs);
    timer.unref();
  });
  try {
    await Promise.race([approvals.settleSignalDeliveries().catch(() => undefined), budget]);
  } finally {
    clearTimeout(timer);
  }
}

/** Same error envelope as every other API error; no internal detail. */
function sendUnavailable(res: ServerResponse): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body: ApiErrorBody = { statusCode: 503, code: 'API_UNAVAILABLE', message: 'The API is not available.' };
  res.statusCode = 503;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}

/** The function handler Vercel invokes (through `api/index.js`, reached by the `/api/(.*)` rewrite in vercel.json). */
export const handler: VercelHandler = createVercelHandler();
