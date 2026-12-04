
# ForgeOps - Failure Handling & Reliability

## 1. Failure Categories

### Transient Failures
Examples:
- Network interruption
- Temporary service unavailability

These may be retried.

### Permanent Failures
Examples:
- Invalid configuration
- Invalid activity input
- Permission denied

These should not be retried automatically.

### Infrastructure Failures
Examples:
- Worker crash
- Temporary infrastructure outage

Temporal durability and activity recovery mechanisms
should help recover execution.

### Worker Runtime Dispatch Failures (ADR-021)
Every try of the dispatch activity sends a new job ID
for the same logical attempt. Temporal does the
retries (each try is visible in its history); the
HTTP client never retries by itself. A try that ends
without a verified result falls into one of three
kinds (`control-plane.activities.ts`, C-1):

- **Not ready — the job certainly did not run.** No
  connection could be made (refused, host not found,
  network unreachable, connect timeout), or the
  Worker Runtime refused the job before running it:
  `503 JOB_PREDATES_RUNTIME` (restart fence, ADR-025
  Proposed) or `503 BUSY`. Retried until the step's
  **Temporal try limit** (§2.1).
- **May have run.** HTTP timeout, a connection broken
  after the request was sent, a redirect, 5xx, 408,
  429, `JOB_REPLAYED`. Retried only while the try
  number is below the Registry's `maximumAttempts`
  (the **run limit**), as before C-1. A lost response
  after the Worker Runtime executed the job means the
  retry executes the activity again: activities must
  be idempotent, and Execution deduplicates by
  `executionId + stepId + attempt`.
- **Permanent — never retried.** The job was
  rejected: `401 INVALID_SIGNATURE` (also a key
  mismatch during a rotation), `403 JOB_EXPIRED`,
  `403 JOB_NOT_YET_VALID`, `400 INVALID_ENVELOPE`,
  unsupported protocol, `409 REGISTRY_VERSION_MISMATCH`,
  activity not allowed. The step fails on that try.
- Forged, malformed or schema-invalid result (also a
  result signed with a key the Control Plane Worker
  does not trust): permanent (non-retryable). The
  result is not recorded and an audit security event
  is created. If that audit write fails, the try is
  retried (a new job re-detects the problem) only
  below the run limit; at the run limit the step ends
  as `INVALID_RESULT` without the audit event (the
  Control Plane Worker logs the failure, and the
  execution's own `execution.failed` audit event
  carries the category).
- A failed outcome reported by the activity: retried
  (if the activity marks it retryable) up to the run
  limit; the final outcome is recorded.
- **A verified result that cannot be recorded**
  (database error while recording it, Medium-1): the
  job ran, so the try is retried only below the run
  limit, like "may have run"; at the run limit the
  step ends with `INFRASTRUCTURE` (`recordStepResult
  failed on try 3; the job may have run, so it is not
  retried beyond try 3`). The same applies to an
  unexpected error while checking a result (`Worker
  Runtime result could not be checked`). Recording is
  one database transaction (result row, step status,
  result logs and, for a conflicting duplicate, its
  security audit event), so a failed recording stores
  nothing and its retry starts clean. A recording
  whose commit succeeded but whose acknowledgement was
  lost is retried too: the new try runs the job again,
  and Execution keeps the first result (an identical
  result is a duplicate; a different one is not
  applied and is audited as
  `execution.step_result_conflict`). If that happens
  on the last allowed try, the execution is failed
  although the step's result was stored.
- **A database write that hangs after the job may
  have run** (Medium-1 hang gap). Every write the
  dispatch activity makes after sending a job
  (recording the result, a step log line, the
  invalid-result audit event) is bounded, and the
  activity keeps heartbeating while it waits, so a
  hung database ends the try inside the activity
  instead of through Temporal's heartbeat timeout:
  - *Database error within the bounds* (refused
    connection, constraint error, ...): an
    infrastructure error, retried below the run
    limit as above.
  - *Database hangs*: the write runs in one
    transaction with `SET LOCAL statement_timeout`
    4 s, `lock_timeout` 2 s and
    `idle_in_transaction_session_timeout` 10 s
    (`CONTROL_PLANE_WRITE_BOUNDS`; nothing changes for
    other sessions or the shared pool). Waiting for a
    pool connection is bounded by the pool's existing
    5 s connect timeout. A hard deadline of 8 s covers
    all of it; when it passes, the connection is
    destroyed (not returned to the pool), so the
    client sends no further statement and nothing
    continues on a reused connection. The
    activity itself gives up after 9 s
    (`DISPATCH_PERSISTENCE_DEADLINE_MS`), and a
    CANCELLING check after a rejected write after 2 s.
    The failure (`recordStepResult timed out on try
    N; ...`) follows the run limit like any other
    error after the job may have run.
  - *What a client-side timeout does not prove.* The
    deadline ends the activity's wait, not the work
    on the server, so a timeout does not prove that
    the server rolled back:
    - a `COMMIT` sent before the deadline can still
      complete on the server after it, so the result
      may be stored although the try reported a
      timeout;
    - a statement already running keeps running on
      the server until its `statement_timeout` (4 s)
      or `lock_timeout` (2 s) ends it; the server
      then rolls back the uncommitted transaction
      when it sees the closed connection;
    - if the network is interrupted, the server may
      not see the connection close; it then ends the
      session and rolls back after
      `idle_in_transaction_session_timeout` (10 s),
      and until then keeps the execution's row lock,
      so the next try may fail on `lock_timeout`
      (one more try that counts toward the run
      limit).
    The retry is safe in every case: recording is
    first-wins per `executionId + stepId + attempt`,
    so a result that did commit is kept, an identical
    retried result is a duplicate, and a different one
    is not applied and is audited (as above).
  These limits fit inside the dispatch's
  start-to-close margin (30 s after the Registry
  timeout, of which the HTTP request may use 15 s), so
  the activity, not Temporal, ends a hung write.
- Worker Runtime refuses to start (credentials in its
  environment, missing production keys, no process
  restrictions in production, one key pair for both
  directions): a configuration error, not retried.
  The Control Plane Worker likewise stops before
  polling Temporal when its dispatch keys are missing
  or invalid.
- Delivery semantics: at-least-once execution of a
  logical attempt, exactly-once recording of its
  result (`docs/security/ADR-021-SECURITY-ASSESSMENT.md`).

## 2. Retry Strategy

- Use exponential backoff.
- Apply maximum retry attempts.
- Add random jitter where appropriate.
- Use activity-specific retry policies.
- Do not retry non-retryable errors.

### 2.1 Dispatch retry policy (C-1)

`prepareExecution` records one plan per step in
Temporal history (`dispatchPlanFor`):

- **Backoff:** the Registry's (currently every
  activity: 2 s, ×2, at most 30 s between tries).
- **Temporal try limit:** the Registry's
  `maximumAttempts`, raised until the backoff waits
  add up to at least 60 s
  (`RUNTIME_NOT_READY_WINDOW_MS`), and capped at 10
  tries (`MAX_DISPATCH_TRIES`). With the current
  Registry this is **6 tries** for every activity
  (waits 2 + 4 + 8 + 16 + 30 = 60 s).
- **Run limit:** the Registry's `maximumAttempts`
  (3; 2 for `release.simulated-deploy`). Every error
  the dispatch activity raises once the job may have
  run ends the step on a try at or beyond it: a "may
  have run" failure, a failed outcome, a failure to
  record a verified result or the invalid-result audit
  event, an unexpected error while checking the
  result. Only "not ready" failures, where the job
  certainly did not run, are retried beyond it.

So a Worker Runtime restart (unreachable for
start-up + the ~10 s restart-fence listen delay,
about 12 s) is survived with time to spare, and the
errors the activity itself raises after the job may
have run stay within the run limit. Three open cases
are not bounded by the run limit: a try in which the
job may have run can still be retried up to the try
limit (6). None of them is fixed:

1. *Temporal itself ends the try* (Control Plane
   Worker crash or freeze, or its Temporal
   connection lost for longer than the 30 s heartbeat
   timeout): see **Residual** below.
2. *`EHOSTUNREACH` / `ENETUNREACH` after delivery*
   (Low-1): treated as "not ready"; see **Known
   limitations** below.
3. *An unsigned `503 BUSY` on plain http* (Low-2):
   something on the network path answers after
   forwarding the job; see **Known limitations**
   below.

A database write that fails or hangs is not one of
them: it is bounded, ends inside the activity and
follows the run limit (§1, Medium-1 and its hang
gap).

*(Corrected after an independent review of the
first C-1 commit, Medium-1: as first committed, a
failure to record a verified result, to write the
invalid-result audit event, or to check the result
was retried up to the Temporal try limit (6) instead
of the run limit, and this section wrongly said such
steps were "retried at most as often as before".)*

**When the tries run out**, the step fails with
category `INFRASTRUCTURE` and a reason such as
`Worker Runtime not ready (no connection) on try 6 of
6; no tries left`; the execution becomes FAILED.
Nothing is recorded as the step's result. There is
no step-level re-run in the MVP: the operator starts
a new execution once the Worker Runtime is healthy.

**Visibility:** every retried try appends a warning
line to the execution's step log with Temporal's real
try number (for example `Try 2 of up to 6: Worker
Runtime not ready (503 JOB_PREDATES_RUNTIME); the job
was not run; retrying`), and the Control Plane Worker
logs the same line with the execution and step IDs.

**Cancellation:** cancelling an execution while a
dispatch waits between tries ends it at once; no
further try is made (Temporal cancels the pending
retry).

**Why the restart fence stays:** the Worker Runtime's
replay cache is in memory and is lost on restart. The
fence refuses every job issued before the new process
started, so a job captured before the restart cannot
be replayed into the new process. The retry policy
only makes the fence's refusals (and the connection
errors while the runtime is down) survivable; a
fenced job is never executed, and the retry is a new
job with a new ID.

**Residual:** a try that Temporal itself times out
(Control Plane Worker crash, the process freezing, or
the Control Plane Worker losing its Temporal
connection for longer than the 30 s heartbeat
timeout) is retried by Temporal up to the try limit,
because the activity never sees how the previous try
ended. A hung *database* write no longer leads here:
it is bounded and ends inside the activity (above).
*(Corrected after the final review of the Medium-1
fix: before the hang fix, heartbeats stopped once the
request ended, so a database write that hung for more
than 30 s also ended through the heartbeat timeout and
was retried up to 6 times.)* Such a try may have run
the activity, so in that rare case a step can run up
to 6 times instead of 3 (or 2). Delivery stays
at-least-once: the activity can run more than once
for one logical attempt. Recording stays
exactly-once: Execution stores at most one result per
`executionId + stepId + attempt`. Activities must be
idempotent. No try counter is kept outside Temporal's
own try number (there is no heartbeat-based
accounting).

**Known limitations (open, from the same review):**

- *Not-ready tries use up try numbers (Medium-2).*
  The run limit is compared with Temporal's try
  number, which "not ready" tries also use. A step
  whose first tries hit a restarting Worker Runtime
  and whose job then runs and fails on try 3 or later
  (2 or later for `release.simulated-deploy`) gets no
  further retry, even though only one try ran it. The
  error is in the safe direction (fewer runs, not
  more), but it reduces availability.
- *Two "no connection" codes are not strictly
  connect-time (Low-1).* `EHOSTUNREACH` and
  `ENETUNREACH` can also be reported on an established
  connection whose packets stopped arriving (for
  example a network partition after the request was
  delivered). Such a try is treated as "not ready"
  and retried up to the try limit although the job
  may have run. Narrow; still bounded by the try
  limit.
- *503 answers are not signed (Low-2).* On plain
  http (allowed on loopback, and anywhere in
  development) something on the network path could
  answer `503 BUSY` after forwarding the job, gaining
  retries up to the try limit. With https this does
  not apply.

## 3. Timeout Strategy

Activities must define:
- Start-to-close timeout
- Schedule-to-close timeout
- Heartbeat timeout when appropriate

The control-plane dispatch activity's start-to-close
timeout is the activity's Registry timeout plus a
margin. The dispatch activity heartbeats while waiting
for the Worker Runtime (ADR-021 §4.8).

## 4. Idempotency

- Important activities must be designed to be idempotent.
- Use stable idempotency keys.
- Prevent duplicate side effects.
- Use downstream idempotency support where available.
- Persist operation results when necessary.

## 5. Deployment Safety

- Deployment activities must have explicit retry policies.
- Automatic retries require safe duplicate-operation handling.
- Production deployment must respect approval policies.

## 6. Execution Failure

- Exhausted retries may result in FAILED execution.
- Failure details must be recorded.
- Sensitive information must not appear in logs.
- Important failures must be auditable.

## 7. Future Improvements

- Dead-letter handling where appropriate.
- Advanced recovery strategies.
- Execution replay tooling.
- Failure notifications.

## 8. Approval Signal Delivery (L4, L4.1, L4.3)

A human approval decision commits first. The Temporal signal that resumes
the interpreter is sent after the commit. This section covers what happens
when that signal does not arrive. API details: `docs/API_DESIGN.md`,
"Approval signal delivery".

### Lifecycle

Columns of `approval_requests`, owned by the Approvals module:

1. **Committed, undelivered.** The decision transaction sets `status`
   (APPROVED / REJECTED) and leaves `signal_delivered_at` NULL. The API
   responds 200 at this point.
2. **Claimed attempt.** A claimer counts the attempt in `signal_attempts`
   and stamps `signal_last_attempt_at`. The claim is an atomic UPDATE under
   a row lock with `SKIP LOCKED`. There are three kinds of claimer:
   - the deciding API process, once, right after the commit;
   - the Control Plane Worker scan, every 15 s;
   - an operator retry.
3. **Delivered.** After Execution confirms the signal, or reports that the
   execution no longer waits for it, `signal_delivered_at` is set. It is
   set only while it is still NULL, and never before success.
4. **Failed attempt.** The row stays undelivered. `signal_last_error`
   records a stable code:
   - `TEMPORAL_UNAVAILABLE`
   - `WORKFLOW_UNAVAILABLE`
   - `EXECUTION_NOT_FOUND`
   - `UNKNOWN`

   The row returns to step 2 when its backoff has passed.

Delivery is at-least-once, not exactly-once. A crash between the signal
and the marker sends the signal again, which is harmless: the interpreter
keeps one decision per step and verifies it against the committed record.
Recovery never changes `status`, `decided_by`, `decided_at`, `reason` or
`comment`.

### Retry and backoff

- The first automatic attempt is due 10 s after the decision, or earlier
  through the post-commit attempt.
- After `n` attempts, the next one is due `10 s · 2^(n−1)` later, capped
  at 5 min.
- There is **no attempt cap**. A decision is never abandoned. Thresholds
  only make it visible.
- Each attempt is bounded: connect 5 s, plus a signal deadline of 5 s.

### Stuck-delivery detection

An undelivered decision needs operator attention when at least one of these
holds:

| Reason | Condition | Configuration (validated at startup) |
|---|---|---|
| `stuck` | undelivered for at least the threshold since `decided_at` | `APPROVAL_SIGNAL_STUCK_AFTER_SECONDS`, default 900, range 60–604800 |
| `repeated_failures` | `signal_attempts` ≥ the threshold | `APPROVAL_SIGNAL_ATTENTION_ATTEMPTS`, default 5, range 2–1000 |
| `workflow_unavailable` | `signal_last_error` is `WORKFLOW_UNAVAILABLE` or `EXECUTION_NOT_FOUND` | — |

Normal backoff is not reported as stuck. With the defaults, the first five
attempts take about 5 minutes, so a short Temporal outage that the retries
absorb never reaches the 15-minute threshold. The rules live in one pure
module (`apps/api/src/modules/approvals/signal-delivery.ts`). The API
listing, the summary and the health check all use it.

### Operator visibility

- **API.** `GET /api/v1/approvals/signal-deliveries?attention=true`
  (`system:read`) returns each decision and a summary: counts per reason,
  the oldest age and the highest attempt count.
- **Health.** `GET /api/v1/system/health` has its own component,
  `approval-signal-delivery`. It is `down` only while a decision needs
  attention, which makes the overall status `degraded`, never `unhealthy`.
  It is also visible under Settings → System.
  - `GET /api/v1/health` is liveness only and stays `ok`.
  - `control-plane-worker` (task queue pollers) is a separate component.
    A worker that is up does not hide a stuck decision.
- **Logs** (Pino JSON). Every attempt logs `approvalId`, `executionId`,
  `workflowId` (ForgeOps workflow), `stepId` and `attempt`. Logs never
  contain step inputs, reasons, comments, tokens or Temporal error text.
  The events are:

  | `event` | Level | When |
  |---|---|---|
  | `approval_signal.delivered` | info | Delivery succeeded; includes `sinceDecisionMs` |
  | `approval_signal.delivery_failed` | warn | A retryable error, with `error` |
  | `approval_signal.workflow_unavailable` | error | The execution or its workflow is gone |
  | `approval_signal.summary` | warn / info | Worker summary, see below |

  The Control Plane Worker logs `approval_signal.summary` after each scan,
  with pending, attention, per-reason counts, oldest age and max attempts:
  - as a warning when attention is needed: at once when the count changes,
    otherwise every 5 min;
  - as info while decisions wait normally;
  - once more when attention clears.
- **Audit.** These events are written to the audit trail:
  - `approval.signal_undeliverable` (warning), once each time a row's error
    becomes `WORKFLOW_UNAVAILABLE` or `EXECUTION_NOT_FOUND`;
  - `approval.signal_retry_requested` and `approval.signal_retry_completed`,
    for every operator retry.

  Temporary outages are not audited; logs cover them.

### Temporal workflow missing

Temporal reports `WorkflowNotFoundError` when the workflow never existed,
was already closed, or was removed by retention. The common local cause is
a restarted in-memory `temporal server start-dev`. The adapter turns this
into `EXECUTION_NOT_ACTIVE`, which is stored as `WORKFLOW_UNAVAILABLE`.
ForgeOps then does the following:

- keeps the decision committed and unchanged;
- never marks it delivered;
- never starts a new workflow for the old execution;
- flags it immediately (`workflow_unavailable`);
- writes one audit event;
- keeps retrying every 5 min. A failed RPC is not proof of permanent
  loss: for example, a wrong namespace that is later corrected recovers on
  its own.

### Manual recovery procedure

1. List what needs attention:
   `GET /api/v1/approvals/signal-deliveries?attention=true`. Note
   `lastError`, `attempts` and `ageSeconds`.
2. For `TEMPORAL_UNAVAILABLE` or `UNKNOWN`:
   - Check `GET /api/v1/system/health`: `temporal` and
     `control-plane-worker` should be up.
   - Restore Temporal or the worker.
   - Then either wait for the next automatic attempt (`nextAttemptAt`), or
     call `POST /api/v1/approvals/:id/signal-delivery/retry` as an Owner.
   - The result is `delivered` or `not_needed`.
3. For `WORKFLOW_UNAVAILABLE` or `EXECUTION_NOT_FOUND`:
   - Confirm in the private Temporal UI or CLI (ADR-017) that workflow
     `execution-<executionId>` does not exist in the configured namespace.
     A retry that returns `failed` with the same error confirms the API's
     view.
   - If the namespace or address was wrong, fix the configuration and
     retry.
   - If the workflow is really gone, the execution cannot resume.
     Orchestration reconciliation (ADR-023, see §9) ends it as FAILED with
     `ORCHESTRATION_WORKFLOW_UNAVAILABLE`:
     - **Automatically**, within about 5 minutes for a terminated workflow,
       and about 10 minutes for a workflow that is not found.
     - **At once**, with `POST /api/v1/executions/:id/reconcile` as an
       Owner. A not-found workflow needs a second call at least 60 s later.
   - The approval decision stays committed and unchanged. The next delivery
     attempt then records the signal as `not_needed`, because the execution
     has ended, and the item leaves the attention list.
   - Do not cancel such an execution to "unstick" it. Before L4.4 that left
     it in `CANCELLING` forever (observed in the L4.3 live check); now
     reconciliation also ends that case as FAILED, but cancel adds nothing.
   - Do not edit `approval_requests` or `executions` by hand.

### Limitations

- Reconciliation of executions whose workflow is gone (§9, ADR-023) is
  implemented, but ADR-023 is still **Proposed**. It needs the owner's
  approval.
- Nothing pushes an alert: visibility relies on the health component,
  structured logs and the API. No paid monitoring service is used.
- Automatic redelivery runs only in the Control Plane Worker. While that
  process is down, the summary log stops. The health component and the
  API still report the backlog from the database.
- `signal_last_error` keeps the last failure code after a later success,
  as history. Only undelivered rows are reported.
- Thresholds are per process (environment). The API and the Control Plane
  Worker should use the same values.

## 9. Orchestration Reconciliation (L4.4, ADR-023)

### Why an execution can become orphaned

The interpreter workflow is the only thing that moves an execution to a
terminal state. If the workflow goes away before it records the outcome,
nothing else finishes the execution. Causes include:

- `temporal workflow terminate`;
- a restarted in-memory dev server;
- retention;
- an interpreter failure outside its own handling, for example a state
  activity that exhausts its retries.

Before L4.4 such an execution stayed RUNNING, WAITING_FOR_APPROVAL or
CANCELLING forever.

### How permanent loss is identified

`TemporalGateway.describeWorkflow` asks Temporal for the workflow's status.
Only Temporal's own answer counts; an RPC error is never treated as loss.

| Temporal says | Execution |
|---|---|
| running / paused | unchanged |
| terminated, failed, timed out | FAILED (`ORCHESTRATION_WORKFLOW_UNAVAILABLE`) |
| cancelled, execution CANCELLING | CANCELLED (normal cancellation semantics) |
| cancelled, no ForgeOps cancel | FAILED |
| not found, confirmed by a second check ≥ 60 s later | FAILED |
| not found for ≥ 3 executions and ≥ half of those inspected (one scan, or the operator endpoint's read-only probe of other active workflows) | unchanged: suspected wrong namespace or address (error log) |
| completed, but execution not terminal | unchanged: deferred, needs investigation |
| continued-as-new / unknown | unchanged: deferred, needs investigation |
| unreachable / deadline / any error | unchanged: deferred, retried next run |

### Who changes what

- `ExecutionReconciliationService`, in the Execution module, gathers the
  evidence.
- `ExecutionControlService.failOrphanedExecution` applies the transition in
  one transaction under the execution row lock. In that transaction it:
  - re-reads the status;
  - transitions to FAILED;
  - fails the current step;
  - writes the audit events;
  - sends the terminal notification.
- Approvals, the Temporal gateway and the Worker Runtime never write
  execution state.
- No replacement workflow is ever started.

### Approval decisions stay immutable

- Reconciliation never touches approval rows. APPROVED stays APPROVED,
  REJECTED stays REJECTED and EXPIRED stays EXPIRED.
- Reconciliation does not mark the signal delivered.
- A request still PENDING when its execution ends becomes CANCELLED
  (L4.5): reason "The execution ended (<status>) before a decision was
  made.", audit `approval.cancelled` with `reasonCode: EXECUTION_TERMINAL`.
  - Approvals performs this write; Execution only announces the terminal
    state after its commit.
  - If that cleanup fails, it rolls back completely and the execution stays
    FAILED.
  - The worker tick's sweep retries it.
- The approval audit (`approval.*`) and the execution audit (`execution.*`)
  stay separate records.

### Duplicate and concurrent reconciliation

- Every path takes the execution row lock and re-reads the status. A
  second worker, an operator request, an interpreter timeout and an API
  cancel therefore serialise.
- Exactly one terminal transition wins. The others are skipped
  (`already_terminal`) or refused by the state machine (409).

### Trigger and cost

- The Control Plane Worker's existing 15 s tick runs the scan after approval
  redelivery.
- It reads active executions with a workflow id that have not changed for
  2 min. It inspects at most 20 per run, and each execution at most every
  5 min, per process.
- Confirmation, throttling and audit-once state lives in memory, so a
  restart only delays work.

### Visibility

- **Execution detail.** It shows FAILED with `failureCategory`
  `ORCHESTRATION_WORKFLOW_UNAVAILABLE` and a fixed reason, and the
  requester is notified.
- **Audit events:**
  - `execution.orchestration_workflow_lost`
  - `execution.failed`
  - `execution.reconciled`
  - `execution.reconciliation_skipped`
  - `execution.reconciliation_deferred`
- **Logs.** `execution_reconciliation.*` events, and the worker's
  `execution_reconciliation.run` when a run changed or flagged something.
- **Operator endpoint.** `POST /api/v1/executions/:id/reconcile` (permission
  `execution:reconcile`, Owners only) answers
  with the outcome, `workflowState`, `deferReason` and
  `manualInterventionRequired`.

### Operator procedure

1. Look for executions that failed with category
   `ORCHESTRATION_WORKFLOW_UNAVAILABLE`, and for
   `execution.reconciliation_deferred` audit events.
2. For `WORKFLOW_COMPLETED` or `UNKNOWN_STATUS`:
   - Inspect the workflow `execution-<executionId>` in the private Temporal
     UI (ADR-017).
   - The execution stays unchanged on purpose; record the incident.
3. For `SUSPECTED_MISCONFIGURATION`, check `TEMPORAL_NAMESPACE` and
   `TEMPORAL_ADDRESS` of the API and the Control Plane Worker.
4. Running the work again means starting a new execution. Terminal
   executions never restart.

### Limitations

- ADR-023 is Proposed and awaits the owner's approval.
- Detection needs a running Control Plane Worker, or an Owner request with
  `execution:reconcile`.
- The pending-approval sweep also needs the Control Plane Worker; the
  post-commit cleanup covers the normal case.
- Each active execution costs one extra `describe` RPC every 5 minutes.
- The misconfiguration breaker needs at least 3 executions in one scan.
  With one or two active executions, a wrong namespace is only stopped by
  the 60 s confirmation, and only if the configuration is fixed within
  that window.
- Not every Temporal failure can be recovered automatically: completed or
  unknown workflows need a human.
