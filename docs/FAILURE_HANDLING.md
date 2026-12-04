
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
- Worker Runtime unreachable, connection refused, or
  dispatch timeout: transient. Temporal retries the
  dispatch activity for the same logical attempt,
  with a new job ID.
- Lost response after the Worker Runtime executed
  the job: the retry executes the activity again.
  Activities must be idempotent, and Execution
  deduplicates by `executionId + stepId + attempt`.
- Forged, malformed or schema-invalid result:
  permanent (non-retryable). The result is not
  recorded and an audit security event is created.

## 2. Retry Strategy

- Use exponential backoff.
- Apply maximum retry attempts.
- Add random jitter where appropriate.
- Use activity-specific retry policies.
- Do not retry non-retryable errors.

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
   - If the workflow is really gone, the execution cannot resume. ForgeOps
     does not end such an execution automatically; record the incident.
   - The approval decision stays committed and unchanged.
   - Do not cancel such an execution to "unstick" it: the cancel is
     accepted, but the execution then stays in `CANCELLING` (observed in
     the L4.3 live check).
   - Do not edit `approval_requests` or `executions` by hand.

### Limitations

- An execution whose workflow is gone is not ended automatically. It
  stays active until an operator investigates.
- Nothing pushes an alert: visibility relies on the health component,
  structured logs and the API. No paid monitoring service is used.
- Automatic redelivery runs only in the Control Plane Worker. While that
  process is down, the summary log stops. The health component and the
  API still report the backlog from the database.
- `signal_last_error` keeps the last failure code after a later success,
  as history. Only undelivered rows are reported.
- Thresholds are per process (environment). The API and the Control Plane
  Worker should use the same values.
