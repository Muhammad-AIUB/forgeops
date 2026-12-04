import { createServer, type Server } from 'node:net';

/**
 * Single-instance guard for the Worker Runtime (ADR-021 security re-review, assessment R-03).
 *
 * Replay protection is per process (in-memory jobId cache + restart fence), so two Worker Runtime instances
 * that accept the same Control Plane key could each accept one copy of a captured job. Until a shared or
 * per-instance replay design is approved, only one instance may run.
 *
 * Mechanism: the process binds a fixed loopback TCP port. `main.ts` takes the lock after loading and
 * validating its configuration, removing unneeded environment variables and checking the process
 * restrictions, and before the restart-fence listen delay and the HTTP server, so a second instance on this
 * host is refused at once instead of after ~10 s. Nothing before the lock accepts work: no job can be served
 * without it. The kernel grants
 * the port to one process at a time, releases it when the process exits or crashes (no stale lock file, no
 * PID reuse problem), and the bind is atomic (no start-up race). It needs no file-system write access, so it
 * works under the Node.js permission model (a named pipe or socket file would need a write grant).
 *
 * Scope: one host, or more exactly one network namespace (each container has its own). It does NOT detect
 * instances on other hosts or in other containers; that is an infrastructure/deployment constraint
 * (exactly one replica) documented in the assessment and runbook. Another program holding the port makes the
 * runtime refuse to start (fail closed).
 */
export const INSTANCE_LOCK_PORT = 4101;
export const INSTANCE_LOCK_HOST = '127.0.0.1';

export class InstanceLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstanceLockError';
  }
}

export interface InstanceLock {
  release(): Promise<void>;
}

export function acquireInstanceLock(port: number = INSTANCE_LOCK_PORT, host: string = INSTANCE_LOCK_HOST): Promise<InstanceLock> {
  return new Promise((resolve, reject) => {
    // Anything that connects is disconnected at once; the port carries no data.
    const server: Server = createServer((socket) => socket.destroy());
    server.once('error', (err: NodeJS.ErrnoException) => {
      reject(
        err.code === 'EADDRINUSE'
          ? new InstanceLockError(
              `Refusing to start: another Worker Runtime instance (or another program) holds the instance lock on ${host}:${port}. ` +
                'Only one Worker Runtime instance is supported.',
            )
          : new InstanceLockError(`Refusing to start: cannot take the instance lock on ${host}:${port} (${err.code ?? 'error'}).`),
      );
    });
    // exclusive: never shared with cluster workers.
    server.listen({ port, host, exclusive: true }, () => {
      server.unref(); // the lock alone does not keep the process alive
      resolve({
        release: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
