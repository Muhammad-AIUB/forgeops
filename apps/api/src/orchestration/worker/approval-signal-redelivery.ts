import type { SignalDeliverySummaryDto } from '@forgeops/contracts';
import type { RedeliveryResult } from '../../modules/approvals/approvals.service';
import type { ReconciliationRunResult } from '../../modules/execution/execution-reconciliation.service';

/** How often the Control Plane Worker looks for committed approval decisions whose signal is undelivered. */
export const APPROVAL_SIGNAL_REDELIVERY_INTERVAL_MS = 15_000;

/** While decisions need attention (or wait for delivery), the summary is repeated at most this often (L4.3). */
export const APPROVAL_SIGNAL_SUMMARY_REPEAT_MS = 5 * 60_000;

interface RedeliveryLogger {
  log(message: unknown, ...optionalParams: unknown[]): void;
  warn(message: unknown, ...optionalParams: unknown[]): void;
}

export interface RedeliveryLoopOptions {
  intervalMs?: number;
  /** Delivery state read after each run, for the structured summary log (L4.3). */
  summarize?: () => Promise<SignalDeliverySummaryDto>;
  summaryRepeatMs?: number;
  /**
   * Orchestration reconciliation (ADR-023), run on the same tick after redelivery so no second polling loop
   * exists. It throttles itself per execution; a failing run is logged and retried on the next tick.
   */
  reconcile?: () => Promise<ReconciliationRunResult>;
  /** L4.5: cancels PENDING approvals whose execution has ended (durable retry of the post-commit listener). */
  cleanupApprovals?: () => Promise<number>;
}

/**
 * Periodic redelivery of approval decision signals (security review L4). A decision commits before its
 * Temporal signal is sent; if that signal fails (Temporal briefly unreachable, API process stopped), the
 * Approvals record keeps it marked undelivered and this loop sends it again through the Approvals and
 * Execution public interfaces. One run at a time; a failed run is logged and retried on the next tick.
 * Independently of this loop, the interpreter reads the committed decision when the approval timer fires,
 * so a decision is never lost even if redelivery is not running. Returns a stop function.
 *
 * Observability (L4.3): after each run the loop reads the delivery summary and logs it as structured JSON:
 * a warning when decisions need operator attention (immediately when the count changes, otherwise at most
 * every `summaryRepeatMs`), an info line while decisions wait normally, and one line when attention clears.
 */
export function startApprovalSignalRedelivery(
  redeliver: () => Promise<RedeliveryResult>,
  logger: RedeliveryLogger,
  options: RedeliveryLoopOptions | number = {},
): () => void {
  const {
    intervalMs = APPROVAL_SIGNAL_REDELIVERY_INTERVAL_MS,
    summarize,
    summaryRepeatMs = APPROVAL_SIGNAL_SUMMARY_REPEAT_MS,
    reconcile,
    cleanupApprovals,
  } = typeof options === 'number' ? { intervalMs: options } : options;
  let running = false;
  let lastAttention = 0;
  let lastPending = 0;
  let lastSummaryAt = Number.NEGATIVE_INFINITY;

  const report = async (): Promise<void> => {
    if (!summarize) return;
    let s: SignalDeliverySummaryDto;
    try {
      s = await summarize();
    } catch {
      logger.warn({ event: 'approval_signal.summary_failed' }, 'Approval signal delivery summary could not be read');
      return;
    }
    const now = Date.now();
    const due = now - lastSummaryAt >= summaryRepeatMs;
    const fields = {
      event: 'approval_signal.summary',
      pending: s.pending,
      attention: s.attention,
      stuck: s.stuck,
      repeatedFailures: s.repeatedFailures,
      workflowUnavailable: s.workflowUnavailable,
      oldestPendingAgeSeconds: s.oldestPendingAgeSeconds,
      maxAttempts: s.maxAttempts,
    };
    if (s.attention > 0) {
      if (s.attention !== lastAttention || due) {
        logger.warn(fields, `${s.attention} approval decision(s) need operator attention (GET /api/v1/approvals/signal-deliveries?attention=true)`);
        lastSummaryAt = now;
      }
    } else if (lastAttention > 0) {
      logger.log(fields, 'No approval decision needs operator attention any more');
      lastSummaryAt = now;
    } else if (s.pending > 0 && (s.pending !== lastPending || due)) {
      logger.log(fields, `${s.pending} approval decision(s) awaiting signal delivery, retrying normally`);
      lastSummaryAt = now;
    }
    lastAttention = s.attention;
    lastPending = s.pending;
  };

  const reconcileOnce = async (): Promise<void> => {
    if (!reconcile) return;
    try {
      const r = await reconcile();
      if (r.reconciledFailed + r.reconciledCancelled + r.alreadyTerminal > 0 || r.suspectedMisconfiguration) {
        logger.warn({ event: 'execution_reconciliation.run', ...r }, 'Orchestration reconciliation changed or flagged executions');
      }
    } catch {
      logger.warn({ event: 'execution_reconciliation.run_failed' }, 'Orchestration reconciliation run failed; retrying on the next tick');
    }
  };

  const cleanupOnce = async (): Promise<void> => {
    if (!cleanupApprovals) return;
    try {
      const n = await cleanupApprovals();
      if (n > 0) logger.log({ event: 'approval.terminal_cleanup', cancelled: n }, `${n} pending approval(s) of ended executions cancelled`);
    } catch {
      logger.warn({ event: 'approval.terminal_cleanup_failed' }, 'Pending-approval cleanup failed; retrying on the next tick');
    }
  };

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
      try {
        await report();
        await reconcileOnce();
        await cleanupOnce();
      } finally {
        running = false;
      }
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
