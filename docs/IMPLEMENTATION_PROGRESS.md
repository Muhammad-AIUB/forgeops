# ForgeOps — Implementation Progress

Resume from this file in later sessions. Plan: [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md). Setup: [`LOCAL_DEVELOPMENT.md`](LOCAL_DEVELOPMENT.md).

## Current phase

Phases 0–6 done for the **local development** scope (2026-11-30). Production delivery is blocked by unresolved hosting under the $0 / no-VPS constraints, not by code.

## Feature matrix

Legend: ✅ implemented, tested and integrated in the local stack · 🟡 partial (see notes)

| # | Feature | Backend | Frontend | Tests | Status | Notes |
|---|---|---|---|---|---|---|
| 01 | Authentication | ✅ | ✅ | ✅ | ✅ | Argon2id, opaque DB sessions (hash only), 30 min idle / 12 h absolute, CSRF double-submit, 3-bucket login rate limit |
| 02 | Team & roles | ✅ | ✅ | ✅ | ✅ | Owner-only; last-Owner protection under row locks; role change effective on next request |
| 03 | Dashboard | ✅ | ✅ | ✅ | ✅ | Live data only; consistent status definitions |
| 04 | Projects & repositories | ✅ | ✅ | ✅ | ✅ | Repository metadata is descriptive; integration status always "not configured" |
| 05 | Workflow management | ✅ | ✅ | ✅ | ✅ | Server-numbered immutable versions (DB trigger), drafts, duplicate, archive |
| 06 | Workflow builder | ✅ | ✅ | ✅ | 🟡 | Sequential only; publish concurrency check uses the draft id (see Known issues) |
| 07 | Activity Registry | ✅ | ✅ | ✅ | ✅ | 6 credential-free activities; `http.check-url` intentionally unavailable |
| 08 | Temporal execution engine | ✅ | — | ✅ | ✅ | Generic interpreter, signed dispatch, retries, timeouts, cancel, replay test |
| 09 | Approval center | ✅ | ✅ | ✅ | ✅ | Self-approval blocked; single decision; signal verified against the committed record |
| 10 | Execution monitor | ✅ | ✅ | ✅ | ✅ | 3 s polling while active; incremental logs; "run again" = new execution |
| 11 | Audit & history | ✅ | ✅ | ✅ | ✅ | Append-only (no API + DB trigger); sensitive keys redacted |
| 12 | Notifications | ✅ | ✅ | ✅ | ✅ | In-app only; deduplicated per event |
| 13 | Settings & system health | ✅ | ✅ | ✅ | ✅ | Real checks for DB, Temporal, Control Plane Worker pollers, Worker Runtime, registry |

## Test results (last full run, 2026-11-30)

| Suite | Result |
|---|---|
| `packages/contracts` unit | 14 / 14 passed |
| `apps/api` unit + integration (Testcontainers PostgreSQL 16, local Temporal test server) | 246 passed, 0 failed (23 files) after security fixes; orchestration integration 15 / 15 |
| `apps/worker-runtime` | 25 / 25 passed |
| `apps/web` (Vitest + Testing Library) | 51 / 51 passed |
| Full-stack smoke (`scripts/e2e-smoke.mjs`, real API + Temporal + workers + PostgreSQL) | 32 / 32 checks passed |
| Playwright browser E2E (`npm run e2e -w @forgeops/web`, Chromium, real stack) | 12 / 12 passed — the brief's 14 journeys + rejection + logout |
| Typecheck (`tsc --noEmit`) | api, worker-runtime, web, contracts clean |
| Builds | all workspaces build; web bundle warning (640 kB single chunk) |
| Migration parity test | migrations apply cleanly, idempotent, columns match the module schemas |

Browser walkthrough (built-in browser): login, dashboard, executions list, execution detail, builder (approval lock, live validation, discard dialog), approvals on a mobile viewport. No console errors besides the expected pre-login 401.

## Security review (2026-11-30)

No critical or high findings. Fixed: M1 (spoofed X-Forwarded-For; `TRUST_PROXY` now defaults to false), M2 (per-IP and per-account login buckets), M3 (interpreter verifies the committed approval record before releasing a gated step), L1 (DB query params removed from error logs), L2 (production requires `COOKIE_SECURE=true`), L3 (security headers on API responses), L4 partly (pool connection timeout), L5 (capped Worker Runtime response reads), INFO (runtime may report only activity-level failure categories; no build source maps).

Open — needs an owner decision (architecture):
- **M4 — Worker Runtime isolation is not enforced locally.** It runs as the same OS user, can read `.secrets/control-plane-ed25519.pem` and `apps/api/.env`, and can reach PostgreSQL and Temporal on loopback. ADR-021's containment claim holds only with process/user/network isolation (separate OS user or container, no access to control-plane secrets, no route to 5432/7233).

Open — low priority:
- L4: approval decision still uses two pooled connections (pass the transaction into `applyApprovalDecision`).
- L6: CSRF token not rotated at login/logout and not bound to the session (mitigated by SameSite=Strict).
- Failed-login audit rows can grow the append-only table; consider aggregation.
- `POST /auth/password` has no dedicated rate limit (bounded by Argon2 cost).

## Owner decisions (2026-11-30)

- Add Projects and Notifications modules via ADR-022.
- ORM stays Drizzle (ADR-014).
- Provisional local-development defaults for the ADR-021 open points and the approval timeout (plan §9).
- Commit and push at the end of each phase.

## Known issues and technical debt

- Draft id is stable across saves, so publish cannot detect another user's later save to the same draft (needs a draft revision field in the contract).
- Web bundle is a single 640 kB chunk (no route-level code splitting yet).
- E2E runs leave their `e2e-` / `e2e-ui-` data in the local database (nothing is deleted). The per-account login limit (10 per 15 min) can trip if the smoke script and the browser suite run back to back as the same Owner.
- One logical attempt per step; operator-started new attempts after a failure are not implemented (ADR-021 open point 8).
- Worker Runtime replay cache is in memory; dispatch keys are local-development keys (ADR-021 open points 1–2).
- PENDING approvals past `expiresAt` show as EXPIRED in reads before the interpreter expires them.
- Audit `action` filter is exact match only.

## Unresolved architecture decisions (owner)

1. Production hosting of the API, Control Plane Worker, Worker Runtime and Temporal under $0 / no VPS (spike plan Q2).
2. Worker Runtime isolation mechanism (security review M4; ADR-021 open points 5–7).
3. Final dispatch authentication, key management, job TTL, replay persistence and payload limits (ADR-021 §7).
4. Production approval timeout (ADR-007).

## Next exact tasks

1. Owner decision on M4 (Worker Runtime isolation).
2. Draft revision field for publish concurrency; route-level code splitting.
3. Remaining low security items (L4, L6).
