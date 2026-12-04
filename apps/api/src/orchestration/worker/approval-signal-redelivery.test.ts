import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignalDeliverySummaryDto } from '@forgeops/contracts';
import type { ReconciliationRunResult } from '../../modules/execution/execution-reconciliation.service';
import { startApprovalSignalRedelivery } from './approval-signal-redelivery';

describe('startApprovalSignalRedelivery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const logger = () => ({ log: vi.fn(), warn: vi.fn() });
  const none = { delivered: 0, notNeeded: 0, failed: 0 };

  it('runs on every interval until stopped, logging only runs that did something', async () => {
    const redeliver = vi.fn().mockResolvedValueOnce(none).mockResolvedValueOnce({ delivered: 2, notNeeded: 1, failed: 0 });
    const log = logger();
    const stop = startApprovalSignalRedelivery(redeliver, log, 1_000);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(redeliver).toHaveBeenCalledTimes(1);
    expect(log.log).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(redeliver).toHaveBeenCalledTimes(2);
    expect(log.log).toHaveBeenCalledWith(expect.stringContaining('2 delivered, 1 no longer needed, 0 failed'));

    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(redeliver).toHaveBeenCalledTimes(2);
  });

  describe('delivery summary logging (L4.3)', () => {
    const summary = (over: Partial<SignalDeliverySummaryDto> = {}): SignalDeliverySummaryDto => ({
      pending: 0,
      attention: 0,
      stuck: 0,
      repeatedFailures: 0,
      workflowUnavailable: 0,
      oldestPendingAgeSeconds: null,
      maxAttempts: 0,
      thresholds: { stuckAfterSeconds: 900, attentionAttempts: 5 },
      checkedAt: new Date().toISOString(),
      ...over,
    });

    it('warns with structured fields when decisions need attention, repeating only on change or after the repeat interval', async () => {
      const states = [
        summary(),
        summary({ pending: 1, oldestPendingAgeSeconds: 20, maxAttempts: 2 }),
        summary({ pending: 1, attention: 1, workflowUnavailable: 1, oldestPendingAgeSeconds: 35, maxAttempts: 3 }),
        summary({ pending: 1, attention: 1, workflowUnavailable: 1, oldestPendingAgeSeconds: 50, maxAttempts: 3 }),
        summary({ pending: 2, attention: 2, workflowUnavailable: 1, stuck: 1, oldestPendingAgeSeconds: 65, maxAttempts: 4 }),
      ];
      let i = 0;
      const summarize = vi.fn(async () => states[Math.min(i++, states.length - 1)]!);
      const log = logger();
      const stop = startApprovalSignalRedelivery(vi.fn().mockResolvedValue(none), log, { intervalMs: 1_000, summarize, summaryRepeatMs: 10_000 });

      await vi.advanceTimersByTimeAsync(1_000); // nothing pending: silent
      expect(log.log).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000); // pending, retrying normally: one info line
      expect(log.log).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'approval_signal.summary', pending: 1, attention: 0, oldestPendingAgeSeconds: 20 }),
        expect.stringContaining('retrying normally'),
      );

      await vi.advanceTimersByTimeAsync(1_000); // needs attention: warning
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenLastCalledWith(
        expect.objectContaining({ event: 'approval_signal.summary', attention: 1, workflowUnavailable: 1, maxAttempts: 3 }),
        expect.stringContaining('need operator attention'),
      );

      await vi.advanceTimersByTimeAsync(1_000); // same count, inside the repeat interval: no repeat
      expect(log.warn).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000); // count changed: warns again
      expect(log.warn).toHaveBeenCalledTimes(2);
      expect(log.warn).toHaveBeenLastCalledWith(expect.objectContaining({ attention: 2, stuck: 1 }), expect.any(String));

      await vi.advanceTimersByTimeAsync(5_000); // unchanged: quiet until the repeat interval has passed
      expect(log.warn).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(log.warn).toHaveBeenCalledTimes(3);
      stop();
    });

    it('logs once when attention clears, and a failing summary never stops redelivery', async () => {
      const summarize = vi
        .fn()
        .mockResolvedValueOnce(summary({ pending: 1, attention: 1, stuck: 1 }))
        .mockRejectedValueOnce(new Error('database down'))
        .mockResolvedValue(summary());
      const redeliver = vi.fn().mockResolvedValue(none);
      const log = logger();
      const stop = startApprovalSignalRedelivery(redeliver, log, { intervalMs: 1_000, summarize });

      await vi.advanceTimersByTimeAsync(1_000);
      expect(log.warn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000); // summary fails: logged, loop continues
      expect(log.warn).toHaveBeenLastCalledWith({ event: 'approval_signal.summary_failed' }, expect.any(String));
      await vi.advanceTimersByTimeAsync(1_000); // the failed read is not mistaken for "cleared"
      expect(log.log).toHaveBeenCalledWith(expect.objectContaining({ attention: 0 }), expect.stringContaining('any more'));
      expect(log.log).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(log.log).toHaveBeenCalledTimes(1);
      expect(redeliver).toHaveBeenCalledTimes(4);
      stop();
    });
  });

  describe('orchestration reconciliation on the same tick (ADR-023)', () => {
    const run = (over: Partial<ReconciliationRunResult> = {}): ReconciliationRunResult => ({
      checked: 0,
      reconciledFailed: 0,
      reconciledCancelled: 0,
      running: 0,
      deferred: 0,
      alreadyTerminal: 0,
      suspectedMisconfiguration: false,
      temporalUnavailable: false,
      ...over,
    });

    it('runs after redelivery on every tick, logs only runs that changed or flagged something, and survives failures', async () => {
      const order: string[] = [];
      const redeliver = vi.fn(async () => (order.push('redeliver'), none));
      const reconcile = vi
        .fn()
        .mockImplementationOnce(async () => (order.push('reconcile'), run({ checked: 2, running: 2 })))
        .mockImplementationOnce(async () => (order.push('reconcile'), run({ checked: 1, reconciledFailed: 1 })))
        .mockRejectedValueOnce(new Error('database down'))
        .mockImplementation(async () => run({ checked: 3, deferred: 3, suspectedMisconfiguration: true }));
      const log = logger();
      const stop = startApprovalSignalRedelivery(redeliver, log, { intervalMs: 1_000, reconcile });

      await vi.advanceTimersByTimeAsync(1_000);
      expect(order).toEqual(['redeliver', 'reconcile']);
      expect(log.warn).not.toHaveBeenCalled(); // nothing changed

      await vi.advanceTimersByTimeAsync(1_000);
      expect(log.warn).toHaveBeenLastCalledWith(
        expect.objectContaining({ event: 'execution_reconciliation.run', reconciledFailed: 1 }),
        expect.stringContaining('changed or flagged'),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(log.warn).toHaveBeenLastCalledWith({ event: 'execution_reconciliation.run_failed' }, expect.any(String));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(log.warn).toHaveBeenLastCalledWith(expect.objectContaining({ suspectedMisconfiguration: true }), expect.any(String));
      expect(redeliver).toHaveBeenCalledTimes(4);
      expect(reconcile).toHaveBeenCalledTimes(4);
      stop();
    });
  });

  it('runs the pending-approval cleanup on every tick, logs only when it cancelled something, and survives failures (L4.5)', async () => {
    const cleanupApprovals = vi.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(2).mockRejectedValueOnce(new Error('db')).mockResolvedValue(0);
    const log = logger();
    const stop = startApprovalSignalRedelivery(vi.fn().mockResolvedValue(none), log, { intervalMs: 1_000, cleanupApprovals });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log.log).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log.log).toHaveBeenCalledWith({ event: 'approval.terminal_cleanup', cancelled: 2 }, expect.stringContaining('2 pending approval(s)'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log.warn).toHaveBeenCalledWith({ event: 'approval.terminal_cleanup_failed' }, expect.any(String));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cleanupApprovals).toHaveBeenCalledTimes(4);
    stop();
  });

  it('never overlaps runs and survives a failing run', async () => {
    let release: () => void = () => undefined;
    const redeliver = vi
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(none))))
      .mockRejectedValueOnce(new Error('database down'))
      .mockResolvedValue(none);
    const log = logger();
    const stop = startApprovalSignalRedelivery(redeliver, log, 1_000);

    await vi.advanceTimersByTimeAsync(3_000); // first run still in flight: ticks 2 and 3 are skipped
    expect(redeliver).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(1_000); // second run rejects
    expect(redeliver).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('retrying on the next tick'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(redeliver).toHaveBeenCalledTimes(3);
    stop();
  });
});
