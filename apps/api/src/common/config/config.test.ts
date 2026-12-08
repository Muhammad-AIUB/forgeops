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

  it('defaults the public invitation limits to ADR-026 §8 values and accepts only positive integers', () => {
    const config = loadConfig(base);
    expect(config.INVITATION_RATE_LIMIT_PER_MINUTE).toBe(10);
    expect(config.INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES).toBe(5);
    expect(loadConfig({ ...base, INVITATION_RATE_LIMIT_PER_MINUTE: '20' }).INVITATION_RATE_LIMIT_PER_MINUTE).toBe(20);
    for (const bad of ['0', '-1', '1.5', 'ten']) {
      expect(() => loadConfig({ ...base, INVITATION_RATE_LIMIT_PER_MINUTE: bad })).toThrow(/INVITATION_RATE_LIMIT_PER_MINUTE/);
      expect(() => loadConfig({ ...base, INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES: bad })).toThrow(/INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES/);
    }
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
