# ForgeOps — Implementation Progress

Resume from this file in later sessions. Plan: [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md). Setup: [`LOCAL_DEVELOPMENT.md`](LOCAL_DEVELOPMENT.md).

## Current phase

Phases 0–6 done for the **local development** scope (2026-11-30). Production delivery is blocked by unresolved hosting under the $0 / no-VPS constraints, not by code.

**2026-12-04 production-readiness pass:** PR #2 (L4.3–L4.5) CI green on all four jobs. ADR-023 operator path now applies the namespace-wide breaker (implemented and tested); ADR-023 itself remains **Proposed** pending explicit owner approval. Temporal TLS / API key and API bind address made configurable. `apps/web/vercel.json`, [`DEPLOYMENT_ARCHITECTURE.md`](DEPLOYMENT_ARCHITECTURE.md), [`PRODUCTION_DEPLOYMENT.md`](PRODUCTION_DEPLOYMENT.md) and [`PRODUCTION_RUNBOOK.md`](PRODUCTION_RUNBOOK.md) added. Nothing is hosted: Temporal, the Control Plane Worker and the Worker Runtime have no $0 card-free host, and Vercel no longer builds the repository's Node.js 20 baseline (owner decision).

**2026-12-04 Node.js 24 migration + readiness probe:** runtime moved from Node.js 20.20 (end of life 2026-04-30; not built by Vercel) to Node.js 24.23.0 (`.nvmrc`, `engines.node` `24.x` in root and every workspace, `@types/node` ^24.19). Rationale and compatibility review in [ADR-024](adr/024-nodejs-24-runtime.md) (**Accepted** by the owner on 2026-12-04). Verified locally on Node 24.23.0: ESLint clean, typecheck (incl. E2E suite), unit tests (contracts 21, worker-runtime 25, web 60, API 110), production build, API integration suite (279/279 pre-existing tests pass with Testcontainers PostgreSQL + Temporal dev server). Added public `GET /api/v1/ready` (200 only when PostgreSQL and Temporal are reachable, 503 otherwise, no details; concurrent probes coalesced) with an integration test (system suite 9/9). Hosting is still blocked (no Vercel login, no card-free always-on host for Temporal and both workers); see [`DEPLOYMENT_ARCHITECTURE.md`](DEPLOYMENT_ARCHITECTURE.md). Browser E2E was not run locally. CI run 47341184406 on commit e0bae24 (Node 24.23.0 confirmed in the setup-node log) passed all four jobs: lint, typecheck + unit tests, API integration, full-stack smoke + browser E2E.

**2026-12-07 Vercel deployment preparation (web + HTTP API):** added the Vercel Function entry point for the API (`api/[...path].js` → `apps/api/src/vercel.ts`; same `AppModule` and `configureApp` pipeline, `init()` instead of `listen()`, cached initialisation with retry after failure, `attachDatabasePool`, bounded `waitUntil` for the post-commit approval signal attempt, no Control Plane Worker), a root `vercel.json` (one project, same origin; SPA fallback excludes `/api/*`), `@vercel/functions` 3.12.1, and [`VERCEL_DEPLOYMENT.md`](VERCEL_DEPLOYMENT.md). Verified locally on Node.js 24.23.0 (unit and integration tests, a compiled-output routing/cookie/CSRF run, `@vercel/nft` trace). **Not run on Vercel**; Temporal, the Control Plane Worker and the Worker Runtime still have no host, so a working deployment is not possible yet. No ADR or architecture decision was changed.

## Feature matrix

Legend: ✅ implemented, tested and integrated in the local stack · 🟡 partial (see notes)

| # | Feature | Backend | Frontend | Tests | Status | Notes |
|---|---|---|---|---|---|---|
| 01 | Authentication | ✅ | ✅ | ✅ | ✅ | Argon2id, opaque DB sessions (hash only), 30 min idle / 12 h absolute, CSRF double-submit, 3-bucket login rate limit |
| 02 | Team & roles | ✅ | ✅ | ✅ | ✅ | Owner-only; last-Owner protection under row locks; role change effective on next request |
| 03 | Dashboard | ✅ | ✅ | ✅ | ✅ | Live data only; consistent status definitions |
| 04 | Projects & repositories | ✅ | ✅ | ✅ | ✅ | Repository metadata is descriptive; integration status always "not configured" |
| 05 | Workflow management | ✅ | ✅ | ✅ | ✅ | Server-numbered immutable versions (DB trigger), drafts with revisions (optimistic concurrency), duplicate, archive |
| 06 | Workflow builder | ✅ | ✅ | ✅ | ✅ | Sequential only; save and publish send the draft id + revision; 409 conflicts keep local edits with reload / re-apply recovery |
| 07 | Activity Registry | ✅ | ✅ | ✅ | ✅ | 6 credential-free activities; `http.check-url` intentionally unavailable |
| 08 | Temporal execution engine | ✅ | — | ✅ | ✅ | Generic interpreter, signed dispatch, retries, timeouts, cancel, replay test |
| 09 | Approval center | ✅ | ✅ | ✅ | ✅ | Self-approval blocked; single decision in one transaction; signal sent after commit and redelivered; timeout race settled by the record |
| 10 | Execution monitor | ✅ | ✅ | ✅ | ✅ | 3 s polling while active; incremental logs; "run again" = new execution |
| 11 | Audit & history | ✅ | ✅ | ✅ | ✅ | Append-only (no API + DB trigger); sensitive keys redacted |
| 12 | Notifications | ✅ | ✅ | ✅ | ✅ | In-app only; deduplicated per event |
| 13 | Settings & system health | ✅ | ✅ | ✅ | ✅ | Real checks for DB, Temporal, Control Plane Worker pollers, Worker Runtime, registry, approval signal delivery (L4.3) |

## Test results (local — not yet run in GitHub Actions)

All rows were re-run on 2026-11-30 after the approval decision atomicity change (L4), except the builds row's bundle note, which is unchanged. After the approval response latency change (L4.1) the `apps/api` suite, typecheck, lint, full-stack smoke and Playwright were re-run again (results below); `contracts`, `worker-runtime` and `web` unit suites were not changed and not re-run.

| Suite | Result |
|---|---|
| `packages/contracts` unit | 20 / 20 passed |
| `apps/api` unit + integration (Testcontainers PostgreSQL 16, local Temporal test server; one `vitest run`) | 310 / 310 passed (24 files), 0 skipped (L4.1: 9 new approval delivery tests) |
| `apps/worker-runtime` | 25 / 25 passed |
| `apps/web` (Vitest + Testing Library) | 60 / 60 passed |
| Full-stack smoke (`scripts/e2e-smoke.mjs`, real API + Temporal + workers + PostgreSQL) | 35 / 35 checks passed |
| Playwright browser E2E (`--forbid-only`, Chromium, real stack) | 13 / 13 passed — the brief's 14 journeys + rejection + logout + two-user draft conflict |
| L4 live checks (real stack; one extra API instance with a 60 s approval timeout, one whose Temporal address is unreachable) | 22 / 22 passed: decision persisted with 200 while the API cannot reach Temporal, Control Plane Worker redelivered it (~25 s) and the execution completed; duplicate 409; timeout-first, decision-just-before-timeout with a lost signal (interpreter followed the record), and three deadline races — execution, approval and audit always agreed; no undelivered decision left. UI checked in the browser through the unreachable-Temporal API: approve shows Approved, execution completed after redelivery |
| L4.1 live checks (real stack; extra API instance whose Temporal address is unreachable) | Approve / reject response with Temporal unreachable: before 5078–5358 ms (median 5250, n = 6), after 33–159 ms (median 49, n = 6); with Temporal reachable: before 67–94 ms (median 78), after 31–59 ms (median 49). All 12 executions of the "after" run reached the expected COMPLETED / FAILED; duplicate decisions answered 409. Crash checks: (A) outage API killed right after 3 commits → worker delivered all 3, executions COMPLETED; (B) Control Plane Worker stopped while 3 decisions committed → rows stayed undelivered (attempts 1) for 40 s, delivered after the worker restarted, executions COMPLETED; (C) two Control Plane Workers running → 4 decisions each claimed by exactly one worker (attempts 2 = API claim + one worker claim), executions COMPLETED. No undelivered decision left |
| Typecheck (`tsc --noEmit`, incl. `typecheck:e2e`) | api, worker-runtime, web, contracts clean (`npm run typecheck`, `typecheck:e2e`; re-run after L4.2) |
| Lint (ESLint 10, L4.2) | `npm run lint` exit 0: 211 files inspected (contracts 8, api 115, web 78, worker-runtime 6, root scripts + config 4), 0 errors, 0 warnings. Gate verified: deliberate violations in disposable files → exit 1, both reported; workspace without a `lint` script → exit 1; ignored/empty target → exit 2. Before L4.2 `npm run lint` linted nothing (see below) |
| L4.3 (2026-12-01) | `apps/api` unit + integration: 343 / 343 passed (25 files). Of these, 33 are new: 21 unit (attention rules, error mapping, backoff, config validation, worker summary logging) and 12 integration (10 approval L4.3, 1 real-Temporal missing-workflow, 1 migration CHECK). The 10 L4.3 approval tests were also run 3× in a row, all passing. Contracts 20 / 20, worker-runtime 25 / 25, web 60 / 60. `npm run lint` and `npm run typecheck` exit 0. Full-stack smoke and Playwright were not re-run |
| L4.3 live check (isolated API + worker, throwaway database, separate Temporal namespace) | 17 / 18 checks as planned. Passing: Temporal workflow terminated while waiting → approve 200 in 58 ms; listed `WORKFLOW_UNAVAILABLE`; health component down with overall `degraded`, `/health` ok, `control-plane-worker` up; one audit event; retry `in_progress`, then `failed WORKFLOW_UNAVAILABLE`; decision unchanged; a normal approval was delivered and its execution COMPLETED. Structured log events were present with correlation fields, and no comment or secret appeared. The failed check was the cancel assumption: cancel was accepted, the execution stuck in `CANCELLING`, and the decision became "not needed". The docs were corrected |
| L4.4 (2026-12-01) | `apps/api` unit + integration: 368 / 368 passed (26 files). Of these, 25 are new: 22 reconciliation integration tests on real PostgreSQL (run 3× in a row, all passing), 2 real-Temporal lifecycle tests plus a `cancelled` assertion, and 1 worker-tick unit test. Contracts 20 / 20, worker-runtime 25 / 25, web 60 / 60. `npm run lint`, `npm run typecheck` and `typecheck:e2e` exit 0 |
| Full-stack smoke and Playwright, after L4.3 + L4.4 (dev stack, migration 0004 applied, API and worker restarted) | smoke 35 / 35 passed; Playwright 13 / 13 passed (`--forbid-only`, Chromium) |
| L4.4 on the dev database (with the owner's approval) | Two executions had been WAITING_FOR_APPROVAL since 2026-11-29 and their workflows were not found in Temporal. The first worker scan reported them `not_found_unconfirmed`; the scan after the 5-min recheck marked both FAILED (`ORCHESTRATION_WORKFLOW_UNAVAILABLE`), with 2 × lost / failed / reconciled audit events. Their approval requests stayed PENDING, and their signals stayed undelivered. 0 active executions remain |
| L4.5 (2026-12-01) | `apps/api` unit + integration: 380 / 380 passed (27 files). New tests:<br>• 8 approval-lifecycle / RBAC integration tests on real PostgreSQL. The reconciliation file passed 30 / 30, three runs in a row.<br>• 1 approvals integration test (the existing rollback test was reworked; see above).<br>• 2 controller-permission unit tests and 1 worker-tick unit test.<br>Contracts 21 / 21 (+1), worker-runtime 25 / 25, web 60 / 60. Lint, typecheck and `typecheck:e2e` exit 0 |
| Smoke and Playwright after L4.5 (dev stack, API and worker restarted, no migration) | smoke 35 / 35; Playwright 13 / 13. The worker's first sweep cancelled the 2 PENDING approvals of the executions reconciled under L4.4 (`EXECUTION_TERMINAL`, 2 audit events). No PENDING approval of a terminal execution remains |
| Builds | all workspaces build; web bundle warning (640 kB single chunk) |
| Migration tests | fresh database (idempotent, columns match the module schemas, revision ≥ 1 enforced), upgrade of a pre-0002 database holding drafts and published versions (all get revision 1), and (L4) upgrade of a pre-0003 database holding approvals in every status (earlier decisions marked delivered, decider check enforced) |

Full-stack smoke and Playwright ran in a local replica of the CI `full-stack` job (throwaway PostgreSQL, fresh migrations, in-memory Temporal).

## Draft revisions (optimistic concurrency, 2026-11-30)

- `workflow_versions.revision` (migration `0002_draft_revision`, `NOT NULL DEFAULT 1`, `CHECK (revision >= 1)`). Existing rows get 1.
- New drafts start at 1; every successful save adds 1; failed saves change nothing; a published version keeps the revision it was published at.
- Save (`PUT /draft`) and publish (`POST /versions`) send `draftId` + `expectedRevision`; discard (`DELETE /draft`) sends them as query parameters. Each write is one conditional statement (`WHERE id = draftId AND status = 'DRAFT' AND revision = expectedRevision`) inside the transaction that locks the workflow row. A stale request gets 409 `DRAFT_REVISION_CONFLICT` with `expected*` / `current*` ids and revisions, and writes nothing.
- The builder tracks the last server-confirmed revision, keeps local edits on a conflict, blocks Save / Publish / Discard until "Load latest draft", and offers "Re-apply my changes" (saved only when the user saves). No automatic retries.
- Once loaded, the builder is never unmounted by a failed background refresh or a later archive (a banner is shown instead), and it is keyed by workflow id so no state carries over between workflows (independent review, 2026-11-30).
- Details: `docs/API_DESIGN.md` §4 "Draft revisions".

Browser walkthrough (built-in browser): login, dashboard, executions list, execution detail, builder (approval lock, live validation, discard dialog), approvals on a mobile viewport. No console errors besides the expected pre-login 401.

## Approval decision atomicity (security review L4, 2026-11-30)

Before: the decision transaction locked the approval row, then `applyApprovalDecision` opened a **second** transaction on another pooled connection that locked the execution row and **signalled Temporal before the decision committed**. Failure modes: (1) signal sent, then the decision commit failed → the interpreter waited on a decision that did not exist and failed the execution as UNVERIFIED; (2) Temporal unreachable → the decision was refused (503) instead of recorded; (3) a slow signal could arrive after the approval timer fired → the approval stayed APPROVED (audited, requester notified) while the execution was TIMED_OUT; (4) two connections per decision under pool pressure.

Now (`approvals.service.ts`, `execution.service.ts`, `interpreter.workflow.ts`, migration `0003_approval_decision_signal_outbox`):
- **One authoritative transaction on one connection:** lock approval row → checks (initiator, PENDING, expiry) → `ExecutionService.assertAwaitingApproval(tx, …)` locks the execution row in the same transaction → conditional write (`WHERE status = 'PENDING'`) → audit event → notification → `signal_delivered_at = NULL` → commit. Lock order is always approval → execution; nothing takes them the other way round.
- **Signal after commit, at least once:** `ExecutionService.deliverApprovalDecision` (still the only Temporal caller, ADR-007 F1) signals only if the execution still waits for that approval, otherwise reports `not_waiting`. Outcome and attempt count are recorded on the approval row. A failed signal never fails the request (200 with the decision).
- **Redelivery:** `ApprovalsService.redeliverPendingDecisions` runs every 15 s in the Control Plane Worker (`approval-signal-redelivery.ts`): undelivered decisions older than 10 s, back-off after a failure (10 s at L4; exponential since L4.1, see below), 50 per run. Duplicate signals are harmless (one decision per step; verified against the record, M3).
- **Timeout race:** `expireApproval` now returns the final status. If a human decision committed first, the interpreter follows that decision (verified as before) instead of timing out (`patched('approval-timeout-honours-committed-decision')`). Histories recorded earlier replay unchanged (fixture `test/orchestration/fixtures/interpreter-approval-timeout-pre-l4.history.json`).
- **Schema (0003):** `approval_requests.signal_delivered_at`, `signal_attempts`, `signal_last_attempt_at`; partial index for the redelivery scan; `CHECK` that APPROVED/REJECTED rows name a decider. Backfill marks earlier decisions delivered (they were signalled before their commit). Historical migrations unchanged.
- **Tests (real PostgreSQL, row locks held by a separate connection to force contention):** concurrent approvals, approve vs reject, same-user duplicates and retries, rollback on injected audit / notification / decision-row failures (DB triggers), cancel vs decision on the execution row, Temporal failure + redelivery, "not needed" redelivery, timeout-first, decision-first and a true timeout race. Interpreter: committed-first approval/rejection, unverifiable committed-first record, cancelled approval at timeout, replay of pre- and post-patch histories.
- API behaviour change: a decision is no longer refused with 503 when Temporal is down. Details: `docs/API_DESIGN.md` §5 "Approval decisions".

## Approval response latency (L4.1, 2026-11-30)

Root cause: after the L4 commit, `ApprovalsService.decide` **awaited** the first signal attempt before answering. With Temporal unreachable, the Temporal client retries its connection until `connectTimeout` (5 s) expires, so every approve / reject took about 5 s although the decision was already committed.

Now (`approvals.service.ts`, `temporal-client.gateway.ts`; no migration, the 0003 columns are reused):
- **Response after commit:** `decide` commits, starts the post-commit attempt in the background and returns the decided `ApprovalDto`. The attempt is tracked (`inFlightDeliveries`), never rejects, is drained for up to 10 s on API shutdown (`beforeApplicationShutdown`) and is awaited by tests (`settleSignalDeliveries`). It is only a latency optimisation: delivery reliability still rests on `signal_delivered_at IS NULL` and the Control Plane Worker's redelivery scan.
- **Claim, then deliver:** the attempt counter and `signal_last_attempt_at` are written when an attempt is **claimed**, before Temporal is called. The API claims only a never-attempted row. The worker scan claims due rows in one `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)`, so concurrent scans (a second worker, or the API) never claim the same row at once and never block on each other. `signal_delivered_at` is written only after Execution confirmed the signal or reported it not needed, and only while still NULL.
- **Backoff:** a claimed row is due again after 10 s · 2^(attempts − 1), capped at 5 min (`REDELIVERY_DEFAULTS.maxRetryDelayMs`). Previously a flat 10 s. Scan interval (15 s), minimum age (10 s) and batch size (50) are unchanged; the scan uses the existing partial index `approval_requests_signal_pending_idx`.
- **Signal deadline:** the signal RPC now has a 5 s deadline (`SIGNAL_DEADLINE_MS`), so one attempt (connect ≤ 5 s + signal ≤ 5 s) stays inside the first 10 s backoff and attempts on one decision do not overlap.
- **Delivery semantics:** at-least-once, not exactly-once. A crash between the signal and the marker update sends the same committed decision again; the interpreter keeps one decision per step and verifies it against the record (M3), so the duplicate changes nothing. A crash after a claim but before the signal delays the row by its backoff; it is never lost. The approval timer's record check (L4) still decides if no signal arrives at all.
- **Tests (real PostgreSQL):** response returns while the signal is still in flight (gated fake Temporal; would hang otherwise) and the claimed row is left alone by an immediate scan; prompt response with Temporal down; post-commit claim never made (API "crash", injected by trigger) → delivered by the scan; claimer crash before signalling → delayed by backoff, then delivered; crash between signal and marker → exactly one identical duplicate, marker never overwritten; three concurrent scans over five decisions → each signalled once; a row locked by another claimer is skipped without blocking (SKIP LOCKED); exponential backoff and 5-min cap; decision committed just before the timeout stays authoritative while undelivered. Existing approval tests now synchronise on `settleSignalDeliveries()` instead of assuming the signal was sent before the response; no assertion was removed.
- **Measured (same controlled outage, see test results):** approve / reject with Temporal unreachable 5250 ms → 49 ms median.

## Security review (2026-11-30)

No critical or high findings. Fixed: M1 (spoofed X-Forwarded-For; `TRUST_PROXY` now defaults to false), M2 (per-IP and per-account login buckets), M3 (interpreter verifies the committed approval record before releasing a gated step), L1 (DB query params removed from error logs), L2 (production requires `COOKIE_SECURE=true`), L3 (security headers on API responses), L4 (pool connection timeout; approval decisions now use one transaction and a redelivered post-commit signal, see above), L5 (capped Worker Runtime response reads), INFO (runtime may report only activity-level failure categories; no build source maps).

Open — needs an owner decision (architecture):
- **M4 — Worker Runtime isolation is not enforced locally.** It runs as the same OS user, can read `.secrets/control-plane-ed25519.pem` and `apps/api/.env`, and can reach PostgreSQL and Temporal on loopback. ADR-021's containment claim holds only with process/user/network isolation (separate OS user or container, no access to control-plane secrets, no route to 5432/7233).

Open — low priority:
- L6: CSRF token not rotated at login/logout and not bound to the session (mitigated by SameSite=Strict).
- Failed-login audit rows can grow the append-only table; consider aggregation.
- `POST /auth/password` has no dedicated rate limit (bounded by Argon2 cost).

## Owner decisions (2026-11-30)

- Add Projects and Notifications modules via ADR-022.
- ORM stays Drizzle (ADR-014).
- Provisional local-development defaults for the ADR-021 open points and the approval timeout (plan §9).
- Commit and push at the end of each phase.

## Lint quality gate (L4.2, 2026-11-30)

Before: the root `lint` script was `npm run lint --workspaces --if-present`, no workspace defined `lint`, and ESLint was not installed, so the command did nothing and exited 0; CI did not call it either.

Now: ESLint 10 flat config (`eslint.config.mjs`; `recommended` + typescript-eslint `recommended`, React hook rules for the web app, per-environment globals, not type-aware), a `lint` script in every workspace (`eslint . --max-warnings 0`), root `npm run lint` = all workspaces (no `--if-present`) then `lint:root`, and a separate `lint` job in `.github/workflows/ci.yml`. Dev dependencies (root, exact versions): `eslint`, `@eslint/js`, `typescript-eslint`, `globals`, `eslint-plugin-react-hooks`. Five genuine findings fixed without behaviour change: two useless initial assignments (`Tabs.tsx`, `lib/api.ts`), an unused import (`TeamPage.tsx`), an unused test constant (`WorkflowBuilderPage.test.tsx`), an unnecessary regex escape (`contracts/src/api.ts`, same matches). Reasons added to four existing `exhaustive-deps` disable comments. Details: `docs/CI.md` "Lint". The `lint` job has not yet run on a GitHub-hosted runner.

## Approval signal observability and recovery (L4.3, 2026-12-01)

**Problem before L4.3.** A failed approval signal was only logged, and why it failed was not stored. That had three consequences:
- A Temporal outage could not be told apart from a workflow that no longer exists.
- A decision whose workflow was gone (Temporal answers `WorkflowNotFoundError`, so the adapter raises `EXECUTION_NOT_ACTIVE`) was retried every 5 min forever, and nobody could see it.
- Operators had no supported way to look at undelivered decisions or retry one.

**What changed.**

Files: `signal-delivery.ts`, `approvals.service.ts`, `approvals.controller.ts`, `system.service.ts`, `approval-signal-redelivery.ts`. Migration: `0004_approval_signal_last_error`.

- **Schema (0004).** One nullable column, `approval_requests.signal_last_error`, with a `CHECK` that allows only `TEMPORAL_UNAVAILABLE`, `WORKFLOW_UNAVAILABLE`, `EXECUTION_NOT_FOUND` and `UNKNOWN`.
  - The change is additive: no backfill and no table rewrite. Existing rows keep NULL.
  - Every other value the operators see is derived from the 0003 columns.
- **Attention rules.** One pure module decides when a decision needs attention:
  - `stuck`: undelivered for at least `APPROVAL_SIGNAL_STUCK_AFTER_SECONDS` (default 900 s);
  - `repeated_failures`: at least `APPROVAL_SIGNAL_ATTENTION_ATTEMPTS` attempts (default 5);
  - `workflow_unavailable`: the workflow or execution is gone.

  Both settings are validated by zod. There is **no attempt cap**, so retries and backoff are unchanged. The default threshold is longer than the first five backoff delays (about 5 min), so normal retrying is not flagged.
- **Visibility.**
  - `GET /approvals/signal-deliveries` (`system:read`) lists undelivered decisions with a summary. It never returns step inputs, the reason or the comment.
  - `/system/health` has a new component, `approval-signal-delivery`. It is `down` only while a decision needs attention, so the overall status becomes `degraded`. `/health` liveness and the `control-plane-worker` check are unchanged and separate.
  - Pino events carry `approvalId`, `executionId`, `workflowId`, `stepId`, `attempt` and `error`:
    - `approval_signal.delivered`
    - `approval_signal.delivery_failed`
    - `approval_signal.workflow_unavailable`
    - `approval_signal.summary`, logged by the worker after each scan and rate-limited.
- **Recovery.** `POST /approvals/:id/signal-delivery/retry` (`execution:approve`, CSRF):
  - It claims the row exactly as the scan does (row lock with `SKIP LOCKED`, attempt counted).
  - It answers `in_progress` if another attempt was claimed less than 15 s ago.
  - It runs one attempt now and returns the real result: `delivered`, `not_needed`, `failed` with the error code, `in_progress`, or `not_eligible` (`NOT_DECIDED` / `ALREADY_DELIVERED`).
  - It never writes decision fields.
  - It writes two audit events: `approval.signal_retry_requested` and `approval.signal_retry_completed`.
- **Workflow gone.**
  - The decision is not changed, not marked delivered, and no new workflow is started.
  - `approval.signal_undeliverable` is audited once each time the condition appears.
  - Retries continue.
  - Manual procedure: `docs/FAILURE_HANDLING.md` §8.
- **Signal payload hardening.** The payload is now built field by field, so correlation data (workflowId, attempt) can never reach Temporal.

## Orchestration reconciliation (L4.4, 2026-12-01; ADR-023 Proposed)

**Problem.** The interpreter workflow is the only thing that finishes an execution. When the workflow disappeared (terminated, dev server restarted, retention, or an interpreter failure outside its handling), the execution stayed active forever. The L4.3 live check showed a cancel of such an execution stuck in `CANCELLING` forever.

**What changed.**

Files: `execution-reconciliation.service.ts` (new), `execution-control.service.ts`, `temporal-gateway.ts` / `temporal-client.gateway.ts`, `execution.controller.ts`, the worker tick, and contracts. No migration and no new execution state.

- **Evidence.** `TemporalGateway.describeWorkflow` maps Temporal's status to `running`, `completed`, `failed`, `cancelled`, `terminated`, `timed_out`, `continued_as_new` or `unknown`.
  - It returns `not_found` only for Temporal's `WorkflowNotFoundError`.
  - Any other error is a 503, which counts as uncertain.
- **Transition.** `ExecutionControlService.failOrphanedExecution` takes the execution row lock and re-reads the status. If the execution is already terminal, it writes nothing and audits `execution.reconciliation_skipped`. Otherwise, in one transaction, it:
  - moves the execution to FAILED with the new failure category `ORCHESTRATION_WORKFLOW_UNAVAILABLE` and a fixed reason;
  - fails the current step;
  - writes audit `execution.orchestration_workflow_lost`, `execution.failed` and `execution.reconciled`;
  - sends one notification.

  The category is not in `RUNTIME_FAILURE_CATEGORIES`, so the untrusted Worker Runtime cannot report it.
- **Rules** (`ExecutionReconciliationService`):

  | Workflow state | Result |
  |---|---|
  | terminated, failed, timed_out, or cancelled without a ForgeOps cancel | FAILED |
  | cancelled while the execution is CANCELLING | CANCELLED (existing `markCancelled`) |
  | completed, continued_as_new, unknown | unchanged; deferred and audited once |
  | not_found | FAILED only after a second answer ≥ 60 s later; never when ≥ 3 executions and ≥ half of one scan are missing (suspected misconfiguration) |
  | Temporal unreachable | unchanged; logged |
- **Trigger.** The Control Plane Worker's existing 15 s tick runs the scan after approval redelivery:
  - only active executions with a workflow id that have been idle ≥ 2 min;
  - at most 20 per run;
  - each execution at most every 5 min, per process.

  Owners can also call `POST /executions/:id/reconcile`. That endpoint required `execution:cancel` at L4.4; L4.5 replaced it with `execution:reconcile`.
- **Approvals.** Reconciliation never touches approval rows:
  - APPROVED and REJECTED decisions are kept. At L4.4 a PENDING request stayed PENDING; since L4.5, Approvals cancels it.
  - The signal is not marked delivered by reconciliation. The next delivery attempt records it as "not needed", through the existing L4 path.
- **Docs.** `docs/adr/023-orchestration-reconciliation.md` (Proposed), `FAILURE_HANDLING.md` §8–9, `API_DESIGN.md` §5, `EXECUTION_STATE_MACHINE.md` §3.

## Approval lifecycle cleanup and reconcile permission (L4.5, 2026-12-01)

**Problems.**
- After L4.4 reconciled an execution to FAILED, its still-PENDING approval stayed "pending" until it expired, although it could no longer be decided.
- The reconcile endpoint borrowed `execution:cancel`.

**What changed** (no migration, no new approval status, no UI change):
- **Status.** The existing `CANCELLED` approval status is reused. It means "no longer actionable before a decision". The web app already shows it, and it disables Approve and Reject (`canDecide: false`).
- **Write.** `ApprovalsService.cancelPendingForTerminalExecution` makes one conditional `UPDATE` (`execution_id = ? AND status = 'PENDING'`). It only runs when Execution reports a terminal status.
  - The reason is "The execution ended (<status>) before a decision was made.".
  - The audit event is `approval.cancelled` with `reasonCode: EXECUTION_TERMINAL`, `previousStatus`, `newStatus` and `executionStatus`, in the same transaction.
  - APPROVED, REJECTED and EXPIRED requests and other executions' requests are never touched.
  - A repeat is a no-op and writes no second event.
  - The cancel path now tags its event with `reasonCode: EXECUTION_CANCELLED`.
- **Module boundary.** Execution announces terminal transitions through `ExecutionService.onTerminal`, after the commit of complete, fail, reconcile-fail, time out and cancel, and provides `getStatuses`. Approvals does the write. There is no cross-module transaction: Execution must not call Approvals, and the lock order would invert.
- **Durable retry.** `cancelPendingForTerminalExecutions` runs on the Control Plane Worker tick. It finds PENDING requests whose execution is terminal. A failed cleanup rolls back completely (status and audit together) and never touches the execution.
- **Concurrency.** Decision, expiry and cleanup all serialise on the approval row lock and re-check PENDING, so exactly one wins.
  - A decision after the execution ended → 409 `EXECUTION_NOT_WAITING_FOR_APPROVAL`, or `APPROVAL_ALREADY_DECIDED` (`details.status: CANCELLED`).
- **RBAC.** New permission `execution:reconcile`, held by Owners only. `POST /executions/:id/reconcile` requires it; `execution:cancel` is unchanged.
- **Docs.** ADR-023 (still Proposed), `API_DESIGN.md`, `FAILURE_HANDLING.md` §9, `SECURITY_DESIGN.md` §3, `IMPLEMENTATION_PLAN.md` permission table.

**Existing test changed.** "rolls the decision back when the execution is no longer waiting" used to make the execution FAILED, which now also cancels the request.
- It now moves the execution on without ending it (`resumeAfterApproval`), so the 409 rollback is still covered with the request PENDING.
- A new test covers the terminal case: the request becomes CANCELLED, and a decision gets 409 `APPROVAL_ALREADY_DECIDED`.
- The L4.4 assertion "PENDING stays PENDING" now expects CANCELLED.

## ADR-021 security audit and dispatch hardening (2026-12-04; ADR-025 Proposed)

Assessment: `docs/security/ADR-021-SECURITY-ASSESSMENT.md` (threat model, findings F-01…F-09, remaining risks R-01…R-08, production checklist).

- F-01 canonical JSON now covers `__proto__` keys (signature coverage).
- F-02 restart fence: jobs issued before the Worker Runtime started are refused (`503 JOB_PREDATES_RUNTIME`, transient); the runtime listens ~10 s after start.
- F-03 production never uses `.secrets/` default key paths; the Control Plane Worker validates keys before polling Temporal.
- F-04/F-05 Worker Runtime started with a minimal environment under the Node.js permission model; refuses control-plane credentials; production refuses to start unrestricted.
- F-06 key rotation with one previous public key per direction; F-07 one key pair for both directions refused.
- F-08 10 s request-body deadline and 64-connection cap on the Worker Runtime; F-09 production requires https for a non-loopback Worker Runtime URL.
- Not solved (infrastructure): OS/container isolation, egress filtering, TLS front end, key-management service.

Independent re-review (2026-12-05, assessment §11–§12): fixed a High link escape in the restricted launch (workspace links in the repository `node_modules` let the runtime read `apps/api/.env`); the restriction check now requires `fs.read` and `inspector` to be denied; a host-local single-instance lock (loopback port 4101); `canonicalJson` refuses non-JSON objects; `WORKER_RUNTIME_URL` without credentials and no disabled TLS verification in production. Added real-PostgreSQL tests for conflicting concurrent results, late and cross-execution results and the unique index.

Committed as `86b93d3` (code) and `446686f` (documentation). When this note was first written they were committed locally only, not pushed, and CI had not run on them; they are now pushed in PR #3 (see "Current state of these commits" below).

Post-commit review (2026-12-05, assessment §13; committed after `446686f`; not pushed when this note was first written, now pushed in PR #3):
- C-1 restart retries: dispatch failures are classified as "not ready" (job not run: no connection, `JOB_PREDATES_RUNTIME`, `BUSY`), "may have run" or "permanent". The step plan gives Temporal 6 tries (backoff covers 60 s, at most 10); only "not ready" tries go beyond the Registry's `maximumAttempts`. Each retried try logs Temporal's real try number to the step log. A Worker Runtime restart no longer fails steps (previously possible in ~6 s). Tested against real Temporal (`dispatch-restart.int.test.ts`).
- C-2 a malformed `WORKER_RUNTIME_URL` is a named configuration error instead of a raw TypeError that could print the value; query and fragment are refused; the Control Plane Worker loads configuration inside its error handler.
- C-3 documentation of the instance-lock order corrected.

Independent review of those commits (2026-12-05, assessment §14; follow-up committed as `ccad011`, documentation in the commit that follows it; **not pushed** when this note was first written, now pushed in PR #3):
- Medium-1 fixed: after the Worker Runtime answered, a failure to record the verified result, to write the invalid-result audit event, or to check the result is retried only below the Registry's `maximumAttempts` (it had used the raised 6-try limit). Tested on real Temporal (`dispatch-restart.int.test.ts`) and real PostgreSQL (`execution-control.int.test.ts`, transaction rollback).
- Medium-1 hang gap fixed (final review): heartbeats run until the dispatch try ends, and its database writes are bounded (`boundedTransaction`: SET LOCAL statement/lock/idle-in-transaction timeouts, pool connect timeout, 8 s deadline that destroys the connection; 9 s activity deadline), so a hung database cannot end the try through Temporal's heartbeat timeout. Tested on real PostgreSQL (`bounded-transaction.int.test.ts`, lock waits in `execution-control.int.test.ts`) and real Temporal (hung recording → 3 and 2 runs).
- Open: Medium-2 ("not ready" tries use up Temporal try numbers), Low-1 (`EHOSTUNREACH`/`ENETUNREACH` after delivery), Low-2 (unsigned 503 on plain http), part of Low-3 (one weak C-1 unit test, test port race).

Current state of these commits (recorded 2026-12-06): all of them are pushed in PR #3. CI run `47445738217` (workflow CI, event `pull_request`, head `003c2793c77b81bcd210b7c18fd351ab89c7c610`) completed with conclusion `success`; all four jobs passed: Lint (ESLint), Typecheck and unit tests, API integration tests, and Full-stack smoke and browser E2E. This does not change ADR-025, which stays **Proposed**; the open items above and the limitations in the ADR remain.

## Known issues and technical debt

- The builder seeds its state once from the cached workflow; if the cache is stale when it opens, the first save is a (safe) 409 instead of showing the newer draft up front. Edits typed while "Load latest draft" is in flight are replaced by the loaded draft.
- Draft conflicts are detected, not merged: the user re-applies their whole version on top of the latest revision (no field-level merge or diff view). Another user's save is only noticed on the next save, publish or discard (no live presence or push notification).
- Web bundle is a single 640 kB chunk (no route-level code splitting yet).
- E2E runs leave their `e2e-` / `e2e-ui-` data in the local database (nothing is deleted). The per-account login limit (10 per 15 min) can trip if the smoke script and the browser suite run back to back as the same Owner.
- One logical attempt per step; operator-started new attempts after a failure are not implemented (ADR-021 open point 8).
- Worker Runtime replay cache is in memory and per process; a restart fence keeps it complete across restarts (ADR-025 Proposed), but only one runtime instance is supported. Dispatch keys are files; no key-management service (ADR-021 open point 1).
- PENDING approvals past `expiresAt` show as EXPIRED in reads before the interpreter expires them.
- Audit `action` filter is exact match only.
- Lint is syntax-level only (not type-aware): rules such as `no-floating-promises` are not enforced. `eslint-plugin-react-hooks` 7 brings Babel into the dev dependencies (React Compiler analysis); only its two classic hook rules are enabled.
- Approval signal redelivery runs only inside the Control Plane Worker process. If that process is down, signals wait (the approval timer's record check still applies the decision, at the latest when the approval times out). Since L4.3 the backlog is visible (`approval-signal-delivery` health component, `GET /approvals/signal-deliveries`, worker summary logs), but nothing pushes an alert.
- An execution whose Temporal workflow is gone, for example after the in-memory dev server restarted:
  - It is ended as FAILED (`ORCHESTRATION_WORKFLOW_UNAVAILABLE`) by orchestration reconciliation (L4.4; ADR-023 is still Proposed).
  - Its still-PENDING approval becomes CANCELLED (L4.5), and an undelivered decision for it is then recorded as "not needed".
  - Detection needs the Control Plane Worker, or an Owner with `execution:reconcile`. It takes up to about 5 min for a terminated workflow and about 10 min for one that is not found.
  - A completed or unknown workflow is only reported, never auto-failed.
  - With fewer than 3 active executions the misconfiguration breaker cannot trigger (`docs/FAILURE_HANDLING.md` §9).
- When Temporal is down or slow, an execution resumes up to roughly 10 s (minimum age) + 15 s (scan interval) after Temporal is back, longer once the backoff has grown (up to 5 min between attempts). The approve / reject response itself no longer waits (L4.1).
- After an approve / reject 200 the execution may still show WAITING_FOR_APPROVAL for a moment; clients must not read the 200 as "execution resumed".
- A client that retries a decision after its own timeout gets 409 `APPROVAL_ALREADY_DECIDED` (with `details.status`), not a replayed 200.
- The approval expiry check in the API uses the API server clock, while the interpreter's timer uses Temporal time; the approval record settles which one won, so clock skew changes who wins near the deadline, not consistency.

## Unresolved architecture decisions (owner)

1. Production hosting of the API, Control Plane Worker, Worker Runtime and Temporal under $0 / no VPS (spike plan Q2).
2. Worker Runtime isolation mechanism beyond the Node.js permission model (security review M4; ADR-021 open points 5–7; assessment R-01, R-02).
3. Final dispatch authentication, key management, job TTL and payload limits (ADR-021 §7); approval of ADR-025 (restart fence, key rotation, restricted launch).
4. Production approval timeout (ADR-007).

## Next exact tasks

1. Owner decision on M4 (Worker Runtime isolation).
2. Route-level code splitting.
3. Remaining low security item L6.
