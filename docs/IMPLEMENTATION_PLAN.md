# ForgeOps — Implementation Plan

Status: active. Started 2026-11-30. Progress is tracked in [`IMPLEMENTATION_PROGRESS.md`](IMPLEMENTATION_PROGRESS.md).

This plan turns the accepted ADRs (001–022) into code. It does not change any architecture decision. Where it sets a value the ADRs leave open, the value is marked **provisional (local development)** and listed in §9.

## 1. Repository layout

npm workspaces (npm is the package manager already used in this repository; Node.js 24 baseline since 2026-12-04, previously 20.20).

```
apps/
  api/              NestJS 11 modular monolith (API) + Control Plane Worker entry point (same codebase, ADR-021)
  web/              React + Vite SPA (ADR-013)
  worker-runtime/   Untrusted Worker Runtime: plain Node HTTP server, no DB/Temporal/API credentials (ADR-021)
packages/
  contracts/        Shared, versioned contracts: workflow definition schema, Activity Registry catalog,
                    job/result envelope schemas, execution states, permissions, API DTO types
smoke-tests/temporal  Existing SDK smoke test (not a workspace)
```

`apps/api/src` layout:

```
main.ts                     HTTP API bootstrap
control-plane-worker.ts     Temporal worker bootstrap (Nest application context, no HTTP)
app.module.ts
common/                     config, database, logging, errors, validation, auth guard + decorators, pagination
modules/
  identity/  projects/  workflow/  execution/  approvals/  audit/  notifications/
  activity-registry/        read-only HTTP view of the contracts catalog (not a business module; no tables)
dashboard/                  read-only composition of module public interfaces (no tables)
system/                     health and safe environment info (no tables)
orchestration/              Temporal client adapter (used only by Execution), interpreter workflow,
                            control-plane activities, job signing/verification
```

Module rules (ADR-002, ADR-003, ADR-022): each module owns its tables and Drizzle schema file; no cross-module foreign keys; cross-module calls go through the other module's exported service (its public interface), never its repository or tables.

## 2. Technology versions (Node 24)

| Area | Choice |
|---|---|
| Language | TypeScript 5.9 (strict) for workspaces. NestJS needs decorator metadata. |
| API | NestJS 11 + Express (ADR-012), `@nestjs/throttler` |
| Validation | zod 4 (shared with the frontend via `packages/contracts`) |
| ORM / DB | Drizzle ORM + drizzle-kit, `pg`, PostgreSQL 16 (ADR-014, ADR-015) |
| Passwords | Argon2id via `@node-rs/argon2` (prebuilt binaries, no native build on Windows) |
| Logging | Pino via `nestjs-pino` 4 (ADR-019) |
| Temporal | `@temporalio/*` 1.27.0 (verified by the smoke test) |
| Frontend | React 19, Vite 8, React Router 7, TanStack Query 5, Tailwind CSS 4, lucide-react |
| Tests | Vitest 4 (+ `unplugin-swc` for Nest decorators), `@temporalio/testing`, Testcontainers 11.14.0 PostgreSQL, Playwright (ADR-018), Testing Library + jsdom 26 |

The runtime moved from Node.js 20 (end of life 2026-04-30, no longer built by Vercel) to Node.js 24 on 2026-12-04. Package upgrades that the old Node 20 pin ruled out (Vitest 5, React Router 8, jsdom 27+, nestjs-pino 5) are now possible but were **not** made in that change; each needs its own upgrade and test run.

## 3. Roles and permissions

Extends `SECURITY_DESIGN.md` §3 for the ADR-022 modules and the brief's team/settings features. Enforced server-side on every route.

| Permission | Owner | Operator |
|---|---|---|
| `workflow:read`, `execution:start`, `execution:read`, `project:read`, `activity:read`, `system:read` | ✓ | ✓ |
| `workflow:create`, `workflow:edit` (includes publish, archive, duplicate) | ✓ | |
| `execution:cancel`, `execution:approve`, `execution:reconcile` (L4.5), `audit:read` | ✓ | |
| `project:manage`, `member:manage`, `settings:manage` | ✓ | |

Every user may read and update their own profile, change their own password and read their own notifications. Approval rules from ADR-009 apply unchanged (approver ≠ initiator; Owners only). The last active Owner cannot be demoted or deactivated.

## 4. API inventory (`/api/v1`)

Errors: `{ statusCode, code, message, details?, requestId }`. Lists: `?page=&pageSize=&sort=` → `{ items, page, pageSize, total }`.
State-changing requests require the CSRF header (§6).

| Area | Endpoints |
|---|---|
| Auth | `GET /auth/csrf`, `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`, `PATCH /auth/me`, `POST /auth/password` |
| Members (Owner) | `GET /members`, `POST /members`, `PATCH /members/:id` (role, displayName), `POST /members/:id/deactivate`, `POST /members/:id/reactivate` |
| Projects | `GET /projects`, `POST /projects`, `GET /projects/:id`, `PATCH /projects/:id`, `POST /projects/:id/archive`, `POST /projects/:id/restore` |
| Activities | `GET /activities`, `GET /activities/:type` |
| Workflows | `GET /workflows`, `POST /workflows`, `GET /workflows/:id`, `PATCH /workflows/:id`, `POST /workflows/:id/archive`, `POST /workflows/:id/duplicate`, `GET /workflows/:id/versions`, `GET /workflows/:id/versions/:versionId`, `PUT /workflows/:id/draft`, `DELETE /workflows/:id/draft`, `POST /workflows/:id/draft/validate`, `POST /workflows/:id/versions` (publish the draft) |
| Executions | `POST /workflows/:id/executions` (202, `Idempotency-Key` header), `GET /executions`, `GET /executions/:id`, `GET /executions/:id/logs`, `POST /executions/:id/cancel` |
| Approvals | `GET /approvals`, `GET /approvals/:id`, `POST /approvals/:id/approve`, `POST /approvals/:id/reject` (reason required) |
| Audit (Owner) | `GET /audit-events` |
| Notifications | `GET /notifications`, `GET /notifications/unread-count`, `POST /notifications/:id/read`, `POST /notifications/read-all` |
| Dashboard | `GET /dashboard/summary` |
| System | `GET /health` (public liveness, no details), `GET /system/health`, `GET /system/info` |

"Retry" of a terminal execution starts a **new** execution of the same pinned version (`EXECUTION_STATE_MACHINE.md` §4); it is not a restart.

## 5. Data model (per module)

| Module | Tables |
|---|---|
| Identity | `users`, `sessions` (token hash only) |
| Projects | `projects` |
| Workflow | `workflows` (`project_id` stored id, no FK), `workflow_versions` (DRAFT/PUBLISHED; `version_number` assigned on publish; one draft per workflow) |
| Execution | `executions` (pinned `workflow_version_id`, definition snapshot, `temporal_workflow_id`, `idempotency_key`), `execution_steps`, `execution_step_results` (unique `execution_id + step_id + attempt`), `execution_logs` (bounded) |
| Approvals | `approval_requests` (decision, approver id, reason, timestamps; one decision only) |
| Audit | `audit_events` (append-only; no update/delete API) |
| Notifications | `notifications` (recipient id, kind, link, read_at) |

Migrations: drizzle-kit generated SQL in `apps/api/drizzle/`, reviewed and applied with `npm run db:migrate`. Never destructive resets.

## 6. Security defaults

- Session cookie `forgeops_session`: opaque 256-bit random token, SHA-256 hash stored, `HttpOnly`, `SameSite=Strict`, `Secure` when served over HTTPS (local HTTP dev sets `Secure` off — documented), idle 30 min, absolute 12 h (ADR-010).
- CSRF: double-submit token. `GET /auth/csrf` sets a readable `forgeops_csrf` cookie; every non-GET request must send the same value in `X-CSRF-Token`.
- Login rate limit: 5 attempts / minute / IP + email; generic error for unknown user and wrong password.
- Password change revokes all other sessions. Deactivation revokes all of the user's sessions. A role change takes effect on the user's next request, because every request re-reads the role from the database; sessions are not revoked.
- Logs never contain passwords, tokens, cookies or the `Authorization`/`Cookie` headers (Pino redaction).

## 7. Orchestration (ADR-004, ADR-007, ADR-021)

1. `POST /workflows/:id/executions` → Execution creates a `QUEUED` record with the pinned snapshot and starts Temporal workflow `executionInterpreter` (workflow id `execution-<executionId>`, task queue `forgeops-control-plane`).
2. Interpreter (Control Plane Worker) → activity `markRunning` → for each step in array order:
   - effective approval = Registry minimum ∪ step addition (ADR-008). If required: activity `requestApproval` (Approvals creates the request, Execution sets `WAITING_FOR_APPROVAL`, Notifications informs Owners), then wait for signal `approvalDecision` with the approval timeout. Reject → `FAILED`; timeout → `TIMED_OUT` (ADR-007).
   - activity `dispatchStep`: signs a one-time job, POSTs it to the Worker Runtime, verifies the signed result, validates it against the registered result schema and size limit, and records it through Execution idempotently (`executionId + stepId + attempt`).
3. Completion → `COMPLETED`; exhausted retries / non-retryable failure → `FAILED`; cancel → `CANCELLING` then `CANCELLED`.
4. Only Execution talks to Temporal (client side). Approvals calls Execution's public interface, which signals Temporal.

## 8. Activity Registry (initial, credential-free)

Defined once in `packages/contracts` and implemented in `apps/worker-runtime`. No shell, no secrets, no network egress.

| Type | Risk | Minimum approval | Notes |
|---|---|---|---|
| `core.log-message` | low | none | Writes a bounded message to the execution log |
| `core.wait` | low | none | Waits 1–300 s (heartbeat-safe) |
| `core.checksum` | low | none | SHA-256 of a provided text |
| `core.validate-json` | low | none | Validates a JSON document against a small schema subset |
| `release.simulated-deploy` | high | required | **Simulation only** — performs no real deployment; labelled as such everywhere |
| `http.check-url` | medium | none | **Unavailable**: network egress for the Worker Runtime is not designed (ADR-021 open point 5) |

## 9. Provisional local-development defaults (owner-approved 2026-11-30, not production decisions)

| Open point | Provisional value |
|---|---|
| Job and result authentication (ADR-021 §4.2) | Ed25519-signed job envelopes (Control Plane key) and Ed25519-signed result envelopes (Worker Runtime key), as ADR-021 recommends. Keys generated locally by `npm run keys:generate` into a git-ignored folder. |
| Job validity window | 60 s |
| Replay cache | In memory in the Worker Runtime, plus a restart fence (2026-12-04, ADR-025 Proposed); one runtime instance only |
| Key rotation | One previous public key per direction (2026-12-04, ADR-025 Proposed) |
| Worker Runtime process restrictions | Minimal environment + Node.js permission model via `npm run start` (2026-12-04, ADR-025 Proposed); OS/container isolation not solved |
| Payload limits | 256 KB job input, 256 KB result output |
| Registry location and sync | `packages/contracts`, versioned with the code; both processes build from the same commit |
| Approval timeout (ADR-007) | 24 h (configurable) |
| Worker code pinning, egress control, production hosting | **Not solved** — see Known limitations |

## 10. Phases and ownership

| Phase | Scope | Owner |
|---|---|---|
| 0 | Assessment, ADR-022, this plan | lead |
| 1 | Workspace, contracts, API foundation (config, DB, logging, errors, validation, auth core, CSRF, RBAC guard), web shell + design system | lead + frontend agent |
| 2 | Projects, members/profile, workflow management, builder, Activity Registry | backend agents + frontend agent |
| 3 | Execution, approvals, Temporal interpreter, Control Plane Worker, Worker Runtime | orchestration agent |
| 4 | Dashboard, execution monitor, approval center, audit, notifications, system health | backend + frontend agents |
| 5–7 | UI completion, tests (unit, integration, Temporal, API, E2E), security review, delivery | QA/security agents + lead |

Agents never edit the same files concurrently. Shared files (`app.module.ts`, `packages/contracts`, root configs, migrations) are changed by the lead only.
