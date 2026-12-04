import { describe, expect, it } from 'vitest';
import { AppError } from '../../common/errors/app-error';
import { loadConfig } from '../../common/config/config';
import {
  backoffDelayMs,
  classifySignalError,
  isUnrecoverableSignalError,
  nextSignalAttemptAt,
  signalAttentionReasons,
} from './signal-delivery';
import { REDELIVERY_DEFAULTS } from './approvals.service';

const POLICY = { stuckAfterMs: 15 * 60_000, attentionAttempts: 5 };
const NOW = new Date('2026-12-01T12:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe('classifySignalError', () => {
  it('maps adapter errors to stable codes and never keeps the message', () => {
    expect(classifySignalError(AppError.unavailable('TEMPORAL_UNAVAILABLE', 'connect ECONNREFUSED 10.0.0.1:7233'))).toBe('TEMPORAL_UNAVAILABLE');
    expect(classifySignalError(AppError.conflict('EXECUTION_NOT_ACTIVE', 'gone'))).toBe('WORKFLOW_UNAVAILABLE');
    expect(classifySignalError(AppError.notFound('Execution', 'EXECUTION_NOT_FOUND'))).toBe('EXECUTION_NOT_FOUND');
    expect(classifySignalError(AppError.conflict('SOMETHING_ELSE', 'x'))).toBe('UNKNOWN');
    expect(classifySignalError(new Error('raw temporal error with secrets'))).toBe('UNKNOWN');
    expect(classifySignalError('boom')).toBe('UNKNOWN');
  });

  it('treats only a missing workflow or execution as unrecoverable by retrying', () => {
    expect(isUnrecoverableSignalError('WORKFLOW_UNAVAILABLE')).toBe(true);
    expect(isUnrecoverableSignalError('EXECUTION_NOT_FOUND')).toBe(true);
    expect(isUnrecoverableSignalError('TEMPORAL_UNAVAILABLE')).toBe(false);
    expect(isUnrecoverableSignalError('UNKNOWN')).toBe(false);
    expect(isUnrecoverableSignalError(null)).toBe(false);
  });
});

describe('signalAttentionReasons', () => {
  it('does not flag a decision that is retrying within its normal backoff schedule', () => {
    // Four failed attempts during a short outage: 10 + 20 + 40 s of backoff, decided 2 minutes ago.
    expect(signalAttentionReasons({ decidedAt: ago(120_000), attempts: 4, lastError: 'TEMPORAL_UNAVAILABLE' }, POLICY, NOW)).toEqual([]);
    expect(signalAttentionReasons({ decidedAt: ago(1_000), attempts: 0, lastError: null }, POLICY, NOW)).toEqual([]);
  });

  it('flags a decision undelivered past the stuck threshold (inclusive)', () => {
    expect(signalAttentionReasons({ decidedAt: ago(POLICY.stuckAfterMs - 1), attempts: 1, lastError: null }, POLICY, NOW)).toEqual([]);
    expect(signalAttentionReasons({ decidedAt: ago(POLICY.stuckAfterMs), attempts: 1, lastError: null }, POLICY, NOW)).toEqual(['stuck']);
  });

  it('flags repeated failures at the attempt threshold', () => {
    expect(signalAttentionReasons({ decidedAt: ago(60_000), attempts: 4, lastError: 'UNKNOWN' }, POLICY, NOW)).toEqual([]);
    expect(signalAttentionReasons({ decidedAt: ago(60_000), attempts: 5, lastError: 'UNKNOWN' }, POLICY, NOW)).toEqual(['repeated_failures']);
  });

  it('flags a missing workflow or execution immediately, together with other reasons', () => {
    expect(signalAttentionReasons({ decidedAt: ago(30_000), attempts: 1, lastError: 'WORKFLOW_UNAVAILABLE' }, POLICY, NOW)).toEqual(['workflow_unavailable']);
    expect(
      signalAttentionReasons({ decidedAt: ago(POLICY.stuckAfterMs * 2), attempts: 9, lastError: 'EXECUTION_NOT_FOUND' }, POLICY, NOW),
    ).toEqual(['stuck', 'repeated_failures', 'workflow_unavailable']);
  });

  it('honours a different configured policy', () => {
    const strict = { stuckAfterMs: 60_000, attentionAttempts: 2 };
    expect(signalAttentionReasons({ decidedAt: ago(90_000), attempts: 2, lastError: null }, strict, NOW)).toEqual(['stuck', 'repeated_failures']);
  });
});

describe('backoff schedule', () => {
  it('doubles per attempt from retryAfterMs and is capped, like the redelivery scan', () => {
    const { retryAfterMs, maxRetryDelayMs } = REDELIVERY_DEFAULTS;
    expect([0, 1, 2, 3, 4, 5, 6, 7, 50].map((n) => backoffDelayMs(n, retryAfterMs, maxRetryDelayMs))).toEqual([
      10_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000,
    ]);
  });

  it('computes the next due time from the decision (never attempted) or from the last attempt', () => {
    const decidedAt = ago(60_000);
    expect(nextSignalAttemptAt({ decidedAt, attempts: 0, lastAttemptAt: null }, REDELIVERY_DEFAULTS)).toEqual(
      new Date(decidedAt.getTime() + REDELIVERY_DEFAULTS.minAgeMs),
    );
    const last = ago(5_000);
    expect(nextSignalAttemptAt({ decidedAt, attempts: 3, lastAttemptAt: last }, REDELIVERY_DEFAULTS)).toEqual(new Date(last.getTime() + 40_000));
  });

  it('the default stuck threshold is longer than the first five backoff delays together', () => {
    const config = loadConfig({ DATABASE_URL: 'postgres://unused' });
    const firstFive = [1, 2, 3, 4, 5].reduce(
      (sum, n) => sum + backoffDelayMs(n, REDELIVERY_DEFAULTS.retryAfterMs, REDELIVERY_DEFAULTS.maxRetryDelayMs),
      REDELIVERY_DEFAULTS.minAgeMs,
    );
    expect(config.APPROVAL_SIGNAL_STUCK_AFTER_SECONDS * 1000).toBeGreaterThan(firstFive);
  });
});

describe('signal delivery configuration', () => {
  const base = { DATABASE_URL: 'postgres://user:secret-password@db.internal:5432/forgeops' };

  it('has sensible defaults', () => {
    const config = loadConfig(base);
    expect(config.APPROVAL_SIGNAL_STUCK_AFTER_SECONDS).toBe(900);
    expect(config.APPROVAL_SIGNAL_ATTENTION_ATTEMPTS).toBe(5);
  });

  it('accepts valid overrides', () => {
    const config = loadConfig({ ...base, APPROVAL_SIGNAL_STUCK_AFTER_SECONDS: '120', APPROVAL_SIGNAL_ATTENTION_ATTEMPTS: '3' });
    expect(config.APPROVAL_SIGNAL_STUCK_AFTER_SECONDS).toBe(120);
    expect(config.APPROVAL_SIGNAL_ATTENTION_ATTEMPTS).toBe(3);
  });

  it.each([
    ['APPROVAL_SIGNAL_STUCK_AFTER_SECONDS', '59'],
    ['APPROVAL_SIGNAL_STUCK_AFTER_SECONDS', '604801'],
    ['APPROVAL_SIGNAL_STUCK_AFTER_SECONDS', '15m'],
    ['APPROVAL_SIGNAL_STUCK_AFTER_SECONDS', '90.5'],
    ['APPROVAL_SIGNAL_ATTENTION_ATTEMPTS', '1'],
    ['APPROVAL_SIGNAL_ATTENTION_ATTEMPTS', '1001'],
    ['APPROVAL_SIGNAL_ATTENTION_ATTEMPTS', 'five'],
  ])('rejects %s=%s, naming the field but never echoing values', (name, value) => {
    let message = '';
    try {
      loadConfig({ ...base, [name]: value });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe(`Invalid configuration: ${name}`);
    expect(message).not.toContain('secret-password');
  });
});
