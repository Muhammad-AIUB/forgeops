import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { afterAll, describe, expect, it } from 'vitest';
import { createVercelHandler, type VercelHandler } from './vercel';

/** Nest's static log buffer: while attached, every Nest `Logger` call is queued in memory and never written. */
const nestLogBuffer = Logger as unknown as { isBufferAttached: boolean; logBuffer: unknown[] };

describe('Vercel Function entry point: application logs', () => {
  let handler: VercelHandler | undefined;
  let server: Server | undefined;

  afterAll(async () => {
    await handler?.close();
    await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
  });

  it('writes Nest logs after start-up instead of buffering them forever (the function never calls listen())', async () => {
    handler = createVercelHandler({ waitUntil: () => undefined, attachDatabasePool: () => undefined }, {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      TEMPORAL_ENABLED: 'false',
      // Nothing listens here: start-up does not connect, so the app still initialises.
      DATABASE_URL: 'postgres://user:pass@127.0.0.1:1/none',
    });
    server = createServer(handler);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
    expect(res.status).toBe(200);

    expect(nestLogBuffer.isBufferAttached).toBe(false);
    expect(nestLogBuffer.logBuffer).toHaveLength(0);
  });
});
