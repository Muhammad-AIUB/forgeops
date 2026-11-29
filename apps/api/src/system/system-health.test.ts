import { describe, expect, it } from 'vitest';
import type { ComponentHealthDto } from '@forgeops/contracts';
import { overallHealth, safeDetail } from './system-health';

const c = (name: ComponentHealthDto['name'], status: ComponentHealthDto['status']): ComponentHealthDto => ({
  name,
  status,
  detail: '',
  latencyMs: null,
  checkedAt: new Date(0).toISOString(),
});

describe('overallHealth', () => {
  it('is healthy only when every component is up', () => {
    expect(overallHealth([c('database', 'up'), c('temporal', 'up'), c('worker-runtime', 'up')])).toBe('healthy');
  });
  it('is degraded when a non-database component is down or unknown', () => {
    expect(overallHealth([c('database', 'up'), c('temporal', 'unknown')])).toBe('degraded');
    expect(overallHealth([c('database', 'up'), c('worker-runtime', 'down')])).toBe('degraded');
  });
  it('is unhealthy when the database is down, unknown or missing', () => {
    expect(overallHealth([c('database', 'down'), c('temporal', 'up')])).toBe('unhealthy');
    expect(overallHealth([c('database', 'unknown')])).toBe('unhealthy');
    expect(overallHealth([c('temporal', 'up')])).toBe('unhealthy');
  });
});

describe('safeDetail', () => {
  it('removes URLs (with credentials) and host:port pairs', () => {
    const out = safeDetail('failed to reach postgres://user:secret@db.internal:5432/app and 10.0.0.5:7233 or localhost:7233');
    expect(out).not.toMatch(/secret|db\.internal|10\.0\.0\.5|localhost:7233/);
    expect(out).toContain('[redacted-url]');
  });
  it('keeps plain details and bounds length', () => {
    expect(safeDetail('2 pollers on task queue')).toBe('2 pollers on task queue');
    expect(safeDetail('x'.repeat(1000))).toHaveLength(300);
  });
});
