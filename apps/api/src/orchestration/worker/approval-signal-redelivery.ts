import type { RedeliveryResult } from '../../modules/approvals/approvals.service';

/** How often the Control Plane Worker looks for committed approval decisions whose signal is undelivered. */
export const APPROVAL_SIGNAL_REDELIVERY_INTERVAL_MS = 15_000;

interface RedeliveryLogger {
  log(message: string): void;
  warn(message: string): void;
}

/**
 * Periodic redelivery of approval decision signals (security review L4). A decision commits before its
 * Temporal signal is sent; if that signal fails (Temporal briefly unreachable, API process stopped), the
 * Approvals record keeps it marked undelivered and this loop sends it again through the Approvals and
 * Execution public interfaces. One run at a time; a failed run is logged and retried on the next tick.
 * Independently of this loop, the interpreter reads the committed decision when the approval timer fires,
 * so a decision is never lost even if redelivery is not running. Returns a stop function.
 */
export function startApprovalSignalRedelivery(
  redeliver: () => Promise<RedeliveryResult>,
  logger: RedeliveryLogger,
  intervalMs = APPROVAL_SIGNAL_REDELIVERY_INTERVAL_MS,
): () => void {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const result = await redeliver();
      if (result.delivered + result.notNeeded + result.failed > 0) {
        logger.log(
          `Approval signal redelivery: ${result.delivered} delivered, ${result.notNeeded} no longer needed, ${result.failed} failed`,
        );
      }
    } catch {
      logger.warn('Approval signal redelivery run failed; retrying on the next tick');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
