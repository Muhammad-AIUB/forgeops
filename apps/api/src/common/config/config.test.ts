import { describe, expect, it } from 'vitest';
import { loadConfig, temporalConnectionOptions } from './config';

const base = { DATABASE_URL: 'postgres://user:pass@db.invalid:5432/forgeops' };

describe('loadConfig', () => {
  it('binds the API to loopback unless HOST is set', () => {
    expect(loadConfig(base).HOST).toBe('127.0.0.1');
    expect(loadConfig({ ...base, HOST: '0.0.0.0' }).HOST).toBe('0.0.0.0');
  });

  it('refuses production without secure cookies', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/COOKIE_SECURE/);
    expect(loadConfig({ ...base, NODE_ENV: 'production', COOKIE_SECURE: 'true' }).COOKIE_SECURE).toBe(true);
  });

  it('never echoes configuration values in validation errors', () => {
    expect(() => loadConfig({ DATABASE_URL: '', TEMPORAL_API_KEY: 'super-secret-key' })).toThrow(/^Invalid configuration: DATABASE_URL$/);
  });
});

describe('temporalConnectionOptions', () => {
  it('uses plaintext only for a local Temporal without a key', () => {
    expect(temporalConnectionOptions(loadConfig(base))).toEqual({ address: 'localhost:7233' });
  });

  it('enables TLS when requested', () => {
    expect(temporalConnectionOptions(loadConfig({ ...base, TEMPORAL_TLS: 'true' }))).toEqual({ address: 'localhost:7233', tls: true });
  });

  it('always sends an API key over TLS', () => {
    const config = loadConfig({ ...base, TEMPORAL_ADDRESS: 'ns.acct.tmprl.cloud:7233', TEMPORAL_API_KEY: 'k' });
    expect(temporalConnectionOptions(config)).toEqual({ address: 'ns.acct.tmprl.cloud:7233', tls: true, apiKey: 'k' });
  });
});
