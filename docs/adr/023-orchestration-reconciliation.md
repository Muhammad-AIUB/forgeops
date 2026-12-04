# ADR-023: Reconciling Executions Whose Orchestration Workflow Is Gone

- **Status:** Proposed. It needs the owner's approval before it becomes Accepted. Implemented by L4.4 (reconciliation) and L4.5 (approval cleanup, `execution:reconcile`).
  - (2026-12-05) Commit `fc77d2e` had marked this ADR Accepted "per the owner's release task", but no explicit owner approval could be verified, so the status was restored to Proposed. The operator-path breaker alignment from that commit (§3) is kept.
- **Date recorded:** 2026-12-01
- **Scope:** MVP
- **Relates to:** [ADR-007](007-approval-flow-and-outcomes.md), [ADR-019](019-phased-observability.md), [ADR-021](021-worker-runtime-outside-temporal.md)

## Context

The interpreter workflow in Temporal is the only thing that moves an execution to a terminal state. It records COMPLETED, FAILED, TIMED_OUT or CANCELLED through Execution activities, and only then closes.

If the workflow disappears, nothing ever finishes the execution. This happens when:
- an operator runs `temporal workflow terminate`;
- the in-memory dev server restarts;
- retention removes the workflow;
- the interpreter fails outside its own error handling, for example a state activity exhausts its retries.

L4.3 made the effect on approval signals visible. Its live check also showed two worse effects:
- An execution stays `WAITING_FOR_APPROVAL` forever.
- A cancel of such an execution leaves it in `CANCELLING` forever. Temporal accepts a cancel request for a closed workflow, and no interpreter is left to finish the cancellation.

A Temporal RPC failure on its own does not prove that the workflow is gone. Outages, deadlines and a wrong namespace or address look similar from the client.

## Decision

1. **Terminal state.** An execution whose workflow is definitely gone becomes **FAILED** with the new failure category **`ORCHESTRATION_WORKFLOW_UNAVAILABLE`** and a fixed, non-sensitive reason.
   - No new execution state is added: every active state may already move to FAILED.
   - The category is not in `RUNTIME_FAILURE_CATEGORIES`, so the untrusted Worker Runtime cannot report it.
2. **Ownership.** The Execution module performs the transition, as the only writer of execution state and the only Temporal caller.
   - `ExecutionReconciliationService` gathers the evidence.
   - `ExecutionControlService.failOrphanedExecution` applies the transition in one transaction under the execution row lock. In that transaction it:
     - re-reads the status;
     - writes the transition;
     - settles the steps;
     - writes the audit events;
     - sends the terminal notification.
   - Approvals, the Temporal gateway and the Worker Runtime never write execution state.
3. **Evidence.** Only Temporal's own answer from `describe` counts:

   | Workflow state | Action |
   |---|---|
   | running, paused | none |
   | terminated, failed, timed out | FAILED |
   | cancelled, while the execution is CANCELLING | CANCELLED (the existing cancellation semantics) |
   | cancelled, without a ForgeOps cancel request | FAILED |
   | completed | no change; deferred and reported (the interpreter records the outcome before completing, so this needs a human) |
   | continued-as-new, unknown status | no change; deferred and reported |
   | not found | FAILED, but only when both rules below allow it |
   | Temporal unreachable, or any other error | no change; deferred |

   Two rules protect the `not_found` case. **Both apply to the automatic scan and to the operator endpoint alike; there is no override that bypasses them.**
   - **Confirmation.** A second `not_found` at least 60 s after the first is required. The first answer is remembered in the memory of the process that received it (the Control Plane Worker for the scan, the API process for the endpoint); a restart only delays the failure.
   - **Breaker.** If at least 3 workflows, and at least half of those inspected, are `not_found`, none is failed. This pattern points to a wrong namespace or address, which is logged as an error.
     - Scan: the workflows inspected in that run.
     - Operator endpoint: a `not_found` answer triggers a read-only probe that describes up to 19 other active executions' workflows; the same rule is applied to the target plus the probed workflows. If the probe cannot reach Temporal, the request is deferred (`TEMPORAL_UNAVAILABLE`) and nothing changes.
     - (2026-12-04) Before this change the operator endpoint skipped the breaker while the documentation said both paths followed the same rules. The endpoint now follows the documentation.
4. **Trigger.**
   - The Control Plane Worker's existing 15 s maintenance tick runs the scan after approval redelivery. No new loop is added.
   - The scan reads active executions that have a workflow id and have not changed for 2 minutes. It inspects at most 20 per run, and the same execution at most every 5 minutes.
   - Owners can also trigger it for one execution: `POST /api/v1/executions/:id/reconcile`. This needs the dedicated permission **`execution:reconcile`** (L4.5), which only Owners hold. Reconciling and cancelling are different operations, so `execution:cancel` alone does not grant it, and `execution:cancel` keeps its meaning.
5. **No replacement.** No workflow is ever started again for an old execution (the existing `REJECT_DUPLICATE` reuse policy stays).
6. **Approval decisions are immutable; undecided requests are closed (L4.5).**
   - Reconciliation never writes approval rows. An APPROVED or REJECTED decision, and an EXPIRED request, stay exactly as they are.
   - A request that is still **PENDING** when its execution reaches any terminal state can no longer be decided. Approvals marks it **CANCELLED**, the existing status for "no longer actionable before a decision":
     - the reason text is "The execution ended (<status>) before a decision was made.";
     - the audit event is `approval.cancelled` with `reasonCode: EXECUTION_TERMINAL`, `previousStatus`, `newStatus` and `executionStatus`;
     - this is never a rejection, and no decider is recorded.
   - The existing cancel path (an execution cancel request) keeps its own reason, now tagged `reasonCode: EXECUTION_CANCELLED`.
   - **Ownership.** Execution only announces "execution X is terminal": `ExecutionService.onTerminal`, after the commit of every terminal transition made through `ExecutionControlService` (interpreter activities and reconciliation). An execution that never reached Temporal (QUEUED → FAILED / CANCELLED in `ExecutionService`) cannot have an approval request. Approvals performs the write (`cancelPendingForTerminalExecution`).
   - **Why not one transaction.** One cross-module transaction is not used. Execution must not call Approvals (ADR-007), and the locks would have to be taken execution → approval, the reverse of the decision transaction's approval → execution order.
   - **Retry.** The post-commit call is a fast path. Approvals' sweep on the Control Plane Worker tick (`cancelPendingForTerminalExecutions`) finds every PENDING request whose execution is terminal, through `ExecutionService.getStatuses`, and retries. This is durable without an outbox, because the work is derived from committed state. A failed cleanup rolls back completely (status and audit together) and never affects the execution.
   - **Concurrency.** The cleanup is one conditional `UPDATE … WHERE execution_id = ? AND status = 'PENDING'`. It waits on the row lock of an in-flight decision or expiry, then re-checks, so exactly one of them takes effect.
     - A decision that arrives after the execution ended fails its execution check (409) and rolls back.
     - A decision on an already cancelled request gets 409 `APPROVAL_ALREADY_DECIDED` with `details.status: CANCELLED`.
     - Repeats are no-ops and write no second event.
   - The approval signal is not marked delivered by reconciliation. The next delivery attempt finds a terminal execution and records it as "not needed", through the existing L4 path.
7. **Audit**, all with safe metadata only: `workflowState`, `previousStatus`, `approvalId`, `stepId`, `cancelRequested`, `failureCode`, `source`. Events:
   - `execution.orchestration_workflow_lost`: the evidence;
   - `execution.failed`: the existing transition event;
   - `execution.reconciled`: the outcome;
   - `execution.reconciliation_skipped`: the execution was already terminal;
   - `execution.reconciliation_deferred`: the state is uncertain and needs a human. This event is written once per execution and reason per process, and on every operator request.

   Temporary outages are only logged.

## Alternatives Considered

- **A new execution state, for example ORPHANED.** Rejected. It would need a state machine and UI change, and FAILED with a specific category already says "ended without its outcome".
- **Treat any signal failure as loss.** Rejected. An outage would fail executions.
- **Start a replacement workflow.** Rejected. Steps may already have run. Restarting would re-dispatch them and break ADR-005 and ADR-021 guarantees.
- **Approvals triggers reconciliation on `WORKFLOW_UNAVAILABLE`.** Rejected as the only trigger. It misses executions lost while RUNNING or CANCELLING. The scan covers every case and keeps Approvals out of execution state.
- **Persisted reconciliation state (a migration).** Not needed. Confirmation and throttling state in memory only delays work after a restart; correctness rests on the row lock.

## Consequences

- No execution stays active forever only because its workflow vanished, as long as the Control Plane Worker is running.
- An execution whose workflow completed but whose row is not terminal stays visible as "needs investigation". It is never auto-failed.
- A permanently wrong namespace is reported, and the breaker stops bulk failure (automatic or one-by-one through the operator endpoint) when at least 3 inspected executions are missing. With only one or two active executions the breaker cannot trigger: they are failed after the 60 s confirmation unless the configuration is fixed first. This is a known limitation.
- Each active execution costs one extra Temporal `describe` RPC every 5 minutes.
- PENDING approval requests of any execution that ends are closed as CANCELLED (L4.5): at once after the commit, at the latest on the next worker tick. While the Control Plane Worker is down, a missed cleanup waits.

## Related Decisions

- ADR-007 (approval decisions are recorded by Approvals; Approvals → Execution only).
- ADR-019 (observability: structured logs, health checks, private Temporal UI).
- ADR-021 (trusted Control Plane Worker; the Worker Runtime holds no credentials).
