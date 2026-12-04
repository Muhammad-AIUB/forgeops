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
- `workerRuntime` unhealthy: the Control Plane Worker cannot reach `WORKER_RUNTIME_URL`. Steps retry per their policy and then fail with a clear category; check the Worker Runtime logs for rejected jobs (bad signature, expired, replayed — all expected to be refused).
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

- Bad configuration: revert the variable in the platform's secret store and redeploy; the process refuses to start on invalid values, which is the intended safety net.
- Suspected secret leak or compromise:
  1. Rotate the affected secret immediately (database password, Temporal API key, signing keys — regenerate both key pairs together and redeploy both workers).
  2. Revoke all sessions: delete rows from the sessions table **only via a reviewed script** or by rotating to force re-login; every user must sign in again.
  3. Review audit events (`GET /api/v1/audit-events`) and logs for the affected period.
  4. Keep the Temporal UI private; never expose it to investigate faster.
  5. Record the incident and the follow-up in the repository.
