import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { ACTIVITY_REGISTRY, REGISTRY_VERSION, type ComponentHealthDto, type SystemHealthDto, type SystemInfoDto } from '@forgeops/contracts';
import { APP_CONFIG, type AppConfig } from '../common/config/config';
import { DRIZZLE, type Database } from '../common/database/database.module';
import { TemporalGateway } from '../modules/execution/temporal/temporal-gateway';
import { overallHealth, safeDetail } from './system-health';

export const WORKER_RUNTIME_TIMEOUT_MS = 2000;

/**
 * System health and safe environment info (Feature 13). Every check is real; nothing is reported "up"
 * without being contacted. Details never contain URLs, credentials or secrets.
 */
@Injectable()
export class SystemService {
  private readonly logger = new Logger(SystemService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly gateway: TemporalGateway,
  ) {}

  async health(): Promise<SystemHealthDto> {
    const [database, orchestration, workerRuntime] = await Promise.all([
      this.checkDatabase(),
      this.checkOrchestration(),
      this.checkWorkerRuntime(),
    ]);
    const components = [database, ...orchestration, workerRuntime, this.checkRegistry()];
    return { status: overallHealth(components), components };
  }

  info(): SystemInfoDto {
    return {
      version: this.config.APP_VERSION,
      commit: this.config.GIT_COMMIT ?? null,
      nodeVersion: process.version,
      environment: this.config.NODE_ENV,
      registryVersion: REGISTRY_VERSION,
      temporalNamespace: this.config.TEMPORAL_NAMESPACE,
      deploymentNote:
        'This is a local development setup. Production hosting is unresolved and no production deployment exists.',
    };
  }

  private async checkDatabase(): Promise<ComponentHealthDto> {
    const started = Date.now();
    try {
      await this.db.execute(sql`select 1`);
      return component('database', 'up', 'PostgreSQL reachable', Date.now() - started);
    } catch (err) {
      this.logger.warn({ err }, 'Database health check failed');
      return component('database', 'down', 'PostgreSQL is not reachable', null);
    }
  }

  private async checkOrchestration(): Promise<ComponentHealthDto[]> {
    try {
      const reported = await this.gateway.checkHealth();
      const byName = new Map(reported.map((c) => [c.name, c]));
      return (['temporal', 'control-plane-worker'] as const).map((name) => {
        const c = byName.get(name);
        return c
          ? { ...c, detail: safeDetail(c.detail) }
          : component(name, 'unknown', 'No health information reported', null);
      });
    } catch (err) {
      this.logger.warn({ err }, 'Temporal health check failed');
      return [
        component('temporal', 'unknown', 'Health check failed', null),
        component('control-plane-worker', 'unknown', 'Health check failed', null),
      ];
    }
  }

  private async checkWorkerRuntime(): Promise<ComponentHealthDto> {
    const started = Date.now();
    try {
      const url = new URL('/healthz', this.config.WORKER_RUNTIME_URL);
      const res = await fetch(url, { signal: AbortSignal.timeout(WORKER_RUNTIME_TIMEOUT_MS), redirect: 'error' });
      await res.body?.cancel().catch(() => undefined);
      const latency = Date.now() - started;
      return res.ok
        ? component('worker-runtime', 'up', 'Worker Runtime reachable', latency)
        : component('worker-runtime', 'down', `Worker Runtime answered HTTP ${res.status}`, latency);
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return component(
        'worker-runtime',
        'down',
        timedOut ? `Worker Runtime did not answer within ${WORKER_RUNTIME_TIMEOUT_MS / 1000} s` : 'Worker Runtime is not reachable',
        null,
      );
    }
  }

  private checkRegistry(): ComponentHealthDto {
    const available = ACTIVITY_REGISTRY.filter((a) => a.availability.status === 'available').length;
    return REGISTRY_VERSION && ACTIVITY_REGISTRY.length > 0
      ? component(
          'activity-registry',
          'up',
          `Registry ${REGISTRY_VERSION} loaded: ${ACTIVITY_REGISTRY.length} activities (${available} available)`,
          null,
        )
      : component('activity-registry', 'down', 'Activity Registry is not loaded', null);
  }
}

function component(
  name: ComponentHealthDto['name'],
  status: ComponentHealthDto['status'],
  detail: string,
  latencyMs: number | null,
): ComponentHealthDto {
  return { name, status, detail, latencyMs, checkedAt: new Date().toISOString() };
}
