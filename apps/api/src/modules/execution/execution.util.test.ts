import { describe, expect, it } from 'vitest';
import {
  boundLogMessage,
  boundReason,
  canonicalJson,
  durationMs,
  IDEMPOTENCY_KEY_PATTERN,
  LOG_LIMITS,
  logSlotAction,
  stepResultHash,
} from './execution.util';

describe('execution utilities', () => {
  it('canonicalJson is independent of key order and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe(canonicalJson({ a: { d: [2, { y: 2, z: 1 }] }, b: 1 }));
    expect(canonicalJson(undefined)).toBe('null');
  });

  it('stepResultHash matches for identical results and differs for conflicting ones', () => {
    const a = stepResultHash({ outcome: 'succeeded', output: { x: 1, y: 'two' } });
    expect(stepResultHash({ outcome: 'succeeded', output: { y: 'two', x: 1 } })).toBe(a);
    expect(stepResultHash({ outcome: 'succeeded', output: { x: 2, y: 'two' } })).not.toBe(a);
    expect(stepResultHash({ outcome: 'failed', output: { x: 1, y: 'two' } })).not.toBe(a);
    expect(stepResultHash({ outcome: 'failed', failure: { category: 'PERMANENT', message: 'a' } })).not.toBe(
      stepResultHash({ outcome: 'failed', failure: { category: 'TRANSIENT', message: 'a' } }),
    );
    expect(a).toMatch(/^[a-f0-9]{64}$/);
  });

  it('bounds log messages to 1000 characters', () => {
    expect(boundLogMessage('short')).toBe('short');
    const long = boundLogMessage('x'.repeat(5000));
    expect(long).toHaveLength(LOG_LIMITS.maxMessageLength);
    expect(long.endsWith('…')).toBe(true);
    expect(boundLogMessage('y'.repeat(1000))).toHaveLength(1000);
  });

  it('bounds failure reasons', () => {
    expect(boundReason('r'.repeat(5000)).length).toBe(2000);
  });

  it('stores entries up to the limit, warns once at the limit, then drops', () => {
    expect(logSlotAction(1)).toBe('store');
    expect(logSlotAction(LOG_LIMITS.maxEntriesPerExecution - 1)).toBe('store');
    expect(logSlotAction(LOG_LIMITS.maxEntriesPerExecution)).toBe('warn');
    expect(logSlotAction(LOG_LIMITS.maxEntriesPerExecution + 1)).toBe('drop');
  });

  it('validates idempotency keys', () => {
    expect(IDEMPOTENCY_KEY_PATTERN.test('abc-123_X.y')).toBe(true);
    expect(IDEMPOTENCY_KEY_PATTERN.test('k'.repeat(100))).toBe(true);
    expect(IDEMPOTENCY_KEY_PATTERN.test('k'.repeat(101))).toBe(false);
    expect(IDEMPOTENCY_KEY_PATTERN.test('')).toBe(false);
    expect(IDEMPOTENCY_KEY_PATTERN.test('has space')).toBe(false);
    expect(IDEMPOTENCY_KEY_PATTERN.test('ünïcode')).toBe(false);
  });

  it('computes duration only for finished executions', () => {
    expect(durationMs(null, null)).toBeNull();
    expect(durationMs(new Date(1000), null)).toBeNull();
    expect(durationMs(new Date(1000), new Date(3500))).toBe(2500);
  });
});
