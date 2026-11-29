import type { ComponentHealthDto, HealthStatus } from '@forgeops/contracts';

/**
 * Overall status (Feature 13): unhealthy when the database is down (nothing works without it);
 * degraded when any other component is down or unknown; healthy otherwise.
 */
export function overallHealth(components: readonly ComponentHealthDto[]): HealthStatus {
  const database = components.find((c) => c.name === 'database');
  if (!database || database.status !== 'up') return 'unhealthy';
  return components.every((c) => c.status === 'up') ? 'healthy' : 'degraded';
}

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const HOST_PORT_PATTERN = /\b(?:\d{1,3}(?:\.\d{1,3}){3}|localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+):\d{2,5}\b/gi;

/** Strips URLs and host:port pairs (which may carry credentials or internal topology) from a detail string. */
export function safeDetail(detail: string): string {
  return detail.replace(URL_PATTERN, '[redacted-url]').replace(HOST_PORT_PATTERN, '[redacted-host]').slice(0, 300);
}
