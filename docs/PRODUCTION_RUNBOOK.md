# ForgeOps — Production Runbook

- **Status:** Written for the target architecture in [`DEPLOYMENT_ARCHITECTURE.md`](DEPLOYMENT_ARCHITECTURE.md) §5, which is **not deployed** (no $0 host for Temporal and the workers). Procedures that use ForgeOps' own API were verified in the local stack and CI; procedures that depend on a hosting provider are marked **(not verified)**.
- Deployment steps and variables: [`PRODUCTION_DEPLOYMENT.md`](PRODUCTION_DEPLOYMENT.md). Failure semantics: [`FAILURE_HANDLING.md`](FAILURE_HANDLING.md).

## 1. Deploy

1. Confirm the release gate (`PRODUCTION_DEPLOYMENT.md` §1): four green CI jobs on the commit being deployed.
2. Apply migrations (§7) **before** starting new API/worker code that needs them.
3. Deploy in this order: Worker Runtime → Control Plane Worker → API → web. Workers first, so new workflow tasks are never picked up by old code.
4. Verify (§2). If verification fails, roll back (§8).

## 2. Verify a deployment

- `GET /api/v1/health` → 200 `{"status":"ok"}` (liveness only; reports no dependency).
- `GET /api/v1/ready` → 200 `{"status":"ready"}` only when PostgreSQL answers and Temporal is reachable; otherwise 503 `{"status":"not_ready"}` with no detail. Public, so it suits platform health checks and an external uptime monitor. It does **not** check the Control Plane Worker or the Worker Runtime (the API does not need them to serve requests); `/system/health` covers those. Concurrent probes share one check. Temporal disabled by configuration counts as not ready.
- Signed in: `GET /api/v1/system/health` → each component `healthy`. It checks the database, Temporal reachability, Control Plane Worker pollers on the task queue, the Worker Runtime, the activity registry and approval signal delivery. It never returns credentials or stack traces.
- `GET /api/v1/system/info` → version and commit match the release.
- Run the checklist in `PRODUCTION_DEPLOYMENT.md` §5 with test accounts.

## 3. Logs

All processes log Pino JSON to stdout; the platform's log viewer is the source (Vercel: Project → Logs; other hosts: their log stream) **(not verified)**. Useful fields: `req.id` (request correlation), `executionId`, `workflowId`, `approvalId`, `event`. Cookies, authorization headers, passwords and keys are redacted; if any secret ever appears in a log, treat it as an incident (§10).

Key events:
| Event | Meaning |
|---|---|
| `approval_signal.*` | Post-commit approval signal delivery and redelivery |
| `execution_reconciliation.not_found_unconfirmed` | A workflow is missing; waiting for confirmation |
| `execution_reconciliation.suspected_misconfiguration` (error) | Many workflows missing at once: check `TEMPORAL_ADDRESS` / `TEMPORAL_NAMESPACE`; nothing was failed |
| `execution_reconciliation.failed_orphan` (error) | An execution was failed because its workflow is gone |
| `execution_reconciliation.temporal_unavailable` | Temporal unreachable; nothing changed |

## 4. Diagnose API failures

1. `/api/v1/health` fails → the process is down or not routed: check the platform's deployment status and startup logs. `Invalid configuration: <FIELDS>` names the missing/invalid variables (values are never printed). `COOKIE_SECURE must be true in production` means exactly that.
2. `/api/v1/ready` returns 503 → PostgreSQL or Temporal is unreachable from the API; sign in and read `/system/health` to see which.
3. Health OK but `/system/health` shows `database` unhealthy → check `DATABASE_URL`, TLS, the provider's status, and whether compute is suspended (Neon Free suspends compute when its monthly CU-hours are used up).
4. 5xx responses carry a request id; search logs for it. Users never see stack traces or SQL errors.

## 5. Diagnose Temporal connectivity and worker failures

- `/system/health` → `temporal` unhealthy: verify `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE`, `TEMPORAL_TLS=true` for any networked Temporal, and that `TEMPORAL_API_KEY` is valid and not expired (Temporal Cloud keys expire).
- `controlPlaneWorker` unhealthy (no pollers): the Control Plane Worker is down or connected to a different namespace. Restart it; its startup log prints the task queue and namespace it polls. Executions wait durably in Temporal while it is down; nothing is lost.
- `workerRuntime` unhealthy: the Control Plane Worker cannot reach `WORKER_RUNTIME_URL`. A dispatch keeps retrying for about 60 s (6 tries, `FAILURE_HANDLING.md` §2.1) and then fails with category `INFRASTRUCTURE` (`Worker Runtime not ready … no tries left`); that execution is FAILED and must be started again once the runtime is healthy. Check the Worker Runtime logs for rejected jobs (bad signature, expired, replayed — all expected to be refused).
- Database unavailable or hanging while a dispatch records its result: the Worker Runtime already ran the job, so the dispatch is retried (running the job again) only within the activity's Registry `maximumAttempts` (3; 2 for `release.simulated-deploy`) and then fails with `INFRASTRUCTURE`. A database that answers with an error gives `recordStepResult failed on try N; ...`; one that hangs is cut off after at most 8–9 s per try (statement 4 s, lock wait 2 s, pool wait 5 s, hard deadline 8 s; `FAILURE_HANDLING.md` §1) and gives `recordStepResult timed out on try N; ...`. A timeout does not prove that nothing was stored: a `COMMIT` sent before the deadline can still complete on the server, a statement already running continues until its statement or lock timeout, and after a network interruption the server may keep the transaction (and the execution's row lock) open until its idle-in-transaction timeout (10 s). A result that did commit is kept (first wins) and is visible on the execution. Restore the database, then start a new execution; check whether the activity's effect already happened before repeating it. Exceptions (open; the job may run up to the dispatch's try limit, 6, instead of the Registry limit): the Control Plane Worker itself crashes, freezes or loses Temporal for more than 30 s while a dispatch is in flight (Residual); `EHOSTUNREACH` or `ENETUNREACH` is reported after the job was delivered (Low-1); on plain http, something on the path answers `503 BUSY` after forwarding the job (Low-2) (`FAILURE_HANDLING.md` §2.1).
- Never "fix" a worker by giving it more credentials; the Worker Runtime must stay credential-free.

## 6. Approval signal delivery

- List deliveries needing attention: `GET /api/v1/approvals/signal-deliveries` (Owner). Entries appear when undelivered for longer than `APPROVAL_SIGNAL_STUCK_AFTER_SECONDS` or after `APPROVAL_SIGNAL_ATTENTION_ATTEMPTS` failed attempts. `/system/health` shows the same summary.
- Retry one: `POST /api/v1/approvals/:id/signal-delivery/retry` (Owner, CSRF header). Every retry is audited.
- Retries never stop on their own (no attempt limit) and there is no external alerting yet: someone must check the list or `/system/health`. **Known limitation**, acceptable only while an operator checks daily.
- A decision is never lost: it is committed before any signal, and delivery to a finished execution is recorded as "not needed".

## 7. Reconcile an orphaned execution

- Symptom: an execution stays RUNNING / WAITING_FOR_APPROVAL / CANCELLING although its workflow is gone (terminated, retention, dev server restart).
- The Control Plane Worker scans every 15 s (idle ≥ 2 min, each execution at most every 5 min). To act on one now: `POST /api/v1/executions/:id/reconcile` (Owner, `execution:reconcile`).
- `NOT_FOUND_UNCONFIRMED` → repeat after ≥ 60 s. `SUSPECTED_MISCONFIGURATION` → fix the Temporal address/namespace first; the endpoint **cannot override** this breaker (ADR-023). `WORKFLOW_COMPLETED` / `UNKNOWN_STATUS` → manual investigation; nothing is changed automatically.
- Never start a replacement workflow for an old execution and never edit execution rows by hand.

## 8. Migrations

- Run against staging first, then production, using the direct (non-pooled) URL (`PRODUCTION_DEPLOYMENT.md` §4).
- Drizzle applies each migration in a transaction and records it; a failing migration leaves the previous schema in place. Read the error, fix the migration in a new commit, re-run. **Never** delete rows from the migrations table or run hand-written DDL in production without a reviewed migration.
- Before any risky migration, take a provider snapshot/branch (Neon: create a branch, which is a copy-on-write restore point) **(not verified)**.

## 9. Roll back

- **Web/API on Vercel:** promote the previous deployment (Vercel dashboard → Deployments → Promote/Instant Rollback) **(not verified)**. Safe as long as the schema is backward compatible.
- **Workers:** redeploy the previous image/commit. Do not roll back worker code across a change in the interpreter workflow's determinism without a replay test.
- **Database:** migrations are forward-only. Roll back by a new corrective migration, or restore to a point in time from the provider (Neon Free: 6 h window only — too short for production) — restoring loses all writes after that point, including approvals and audit events, so it is an owner decision.

## 10. Bad configuration and security incidents

### Dispatch key rotation (ADR-025 Proposed; assessment F-06)

Rotate one direction at a time; jobs live at most about 65 s.

1. Control Plane signing key: generate a new Ed25519 pair. On the Worker Runtime set `CONTROL_PLANE_PUBLIC_KEY_PATH` to the new public key and `CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH` to the old one; restart it. Then switch `DISPATCH_PRIVATE_KEY_PATH` on the Control Plane Worker to the new private key; restart it. After two minutes remove `CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH` and restart the runtime (this revokes the old key).
2. Worker Runtime result key: set `WORKER_RUNTIME_PUBLIC_KEY_PATH` (new) and `WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH` (old) on the Control Plane Worker; restart it. Switch `WORKER_RUNTIME_PRIVATE_KEY_PATH` on the runtime; restart it. Then remove `WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH` and restart the Control Plane Worker (this revokes the old key; the old runtime process is gone, so no result signed with the old key can still arrive).
3. Confirm the key ids in both start-up logs (`Dispatch keys loaded …`, `Worker Runtime starting … control-plane keys …`). Key ids are not secret.
4. On suspected compromise of a private key, skip the overlap (no previous key) and switch with dispatch paused: stop the Control Plane Worker first, so no job is signed or verified during the switch (pending activities wait in Temporal; none of them has a schedule-to-start timeout); install the new key files on both sides; start the Worker Runtime, then the Control Plane Worker. Do **not** replace the keys while both are running: a mismatch is not retried (`401 INVALID_SIGNATURE` fails the step permanently; an untrusted result fails it after the activity ran — see below). A step that was in flight when the Control Plane Worker stopped may fail or run again (at-least-once); a failed one needs a new execution.

**Restarts during a rotation.** Each step above restarts one process while the other keeps running. Restart one process at a time, and wait until it is healthy (its key-id start-up line; for the runtime also `workerRuntime` up in `/system/health`) before the next step.
- A Worker Runtime restart makes it unreachable for its start-up time plus the ~10 s restart-fence listen delay. Dispatches in that time fail as "not ready" (no connection, or `503 JOB_PREDATES_RUNTIME`): the job was not run, and Temporal retries it with a new job ID for about 60 s (6 tries). A restart that takes longer than that fails those steps with `INFRASTRUCTURE … no tries left`; start those executions again.
- A job that was running on the Worker Runtime when it stopped is lost; the dispatch sees a broken connection or a timeout ("may have run") and is retried only within the activity's Registry `maximumAttempts`. Those tries are counted by Temporal's try number, which the "not ready" tries of the restart also used, so such a step may get fewer retries than the Registry allows (`FAILURE_HANDLING.md` §2.1, known limitations).
- A Control Plane Worker restart does not lose dispatches: they wait in Temporal and continue when it is back. A try that was in flight is retried after its heartbeat timeout (30 s) and may run the activity again.
- Key-mismatch failures (`401 INVALID_SIGNATURE`, `dispatch.invalid_result`) are permanent and are **not** fixed by any retry: the affected steps stay failed and need a new execution after the configuration is corrected.

Order matters. A Worker Runtime that does not trust the key a job was signed with answers `401 INVALID_SIGNATURE`, which the Control Plane Worker treats as **permanent**: the step fails and is not retried. A Control Plane Worker that does not trust the key a result was signed with records a `dispatch.invalid_result` security event and fails the step **after the activity ran**. So always add the new public key on the verifying side (and restart it) before switching the signing side. If either error appears during a rotation, the order was wrong: restore the previous configuration, then repeat the steps in order.

Only **one** Worker Runtime instance may run (replay protection is per process, assessment R-03). The runtime takes a host-local lock (loopback TCP port 4101) after its configuration, environment and process-restriction checks and before it waits out the restart fence and listens; it refuses to start if the lock is held. This does not detect instances on other hosts or in other containers, so the platform must run exactly one replica. A start refused with "holds the instance lock" means another instance (or another program on port 4101) is running.

`JOB_PREDATES_RUNTIME` (503) after a Worker Runtime restart is expected: the job was refused before it ran and is retried with a new job ID within the dispatch's try limit (about 60 s). It is not retried forever; see "Restarts during a rotation" above. `dispatch.invalid_result` audit events are security events: investigate before retrying.

- Bad configuration: revert the variable in the platform's secret store and redeploy; the process refuses to start on invalid values, which is the intended safety net.
- Suspected secret leak or compromise:
  1. Rotate the affected secret immediately (database password, Temporal API key, signing keys — regenerate both key pairs together and redeploy both workers).
  2. Revoke all sessions: delete rows from the sessions table **only via a reviewed script** or by rotating to force re-login; every user must sign in again.
  3. Review audit events (`GET /api/v1/audit-events`) and logs for the affected period.
  4. Keep the Temporal UI private; never expose it to investigate faster.
  5. Record the incident and the follow-up in the repository.
