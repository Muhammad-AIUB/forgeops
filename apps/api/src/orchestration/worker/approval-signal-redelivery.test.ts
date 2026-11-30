import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
