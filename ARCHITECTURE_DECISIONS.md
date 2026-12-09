# ForgeOps - Architecture Decisions

This document is a single-file overview of the Architecture Decision Records (ADRs) for ForgeOps. It brings together what was decided, why, what was ruled out and what follows from each decision.

- **Source of truth:** the individual records in [`docs/adr/`](docs/adr/README.md). If this summary and a record disagree, the record wins.
- **Status:** ADR-001 to ADR-020 and ADR-026 are `Accepted`; ADR-027 is accepted in direction, with implementation choices awaiting owner review. ADR-021 to ADR-025 are listed in the [ADR index](docs/adr/README.md) and not yet summarised here.
- **Recorded:** 2026-11-29.
- **Decision IDs:** D1–D10 and F1–F14 are the original owner-approved decisions that the records document.
- **Maintenance:** when an ADR is added or changed, update this summary in the same change.

ForgeOps is at the planning stage. These records describe the intended design, not implemented behaviour.

## 1. Decisions at a Glance

| ADR | Decision | IDs | Scope |
|---|---|---|---|
| [001](docs/adr/001-worker-result-persistence.md) | Worker results are persisted through a Control Plane Task Queue | D1, F6 | MVP |
| [002](docs/adr/002-mvp-business-modules.md) | Five business modules; the Worker Runtime is a separate process | D2 | MVP |
| [003](docs/adr/003-no-cross-module-foreign-keys.md) | No foreign keys across module boundaries | F7 | MVP |
| [004](docs/adr/004-generic-temporal-workflow-interpreter.md) | One generic Temporal interpreter that receives a definition snapshot | D3, F5 | MVP |
| [005](docs/adr/005-server-assigned-workflow-versions.md) | The server assigns versions; executions pin a published version ID | F10 | MVP |
| [006](docs/adr/006-sequential-steps-without-dependson.md) | Steps run in array order; no `dependsOn` | F14 | MVP |
| [007](docs/adr/007-approval-flow-and-outcomes.md) | Approvals calls Execution; rejection is `FAILED`, timeout is `TIMED_OUT` | F1, F3 | MVP |
| [008](docs/adr/008-approval-requirements-registry-minimum.md) | The Activity Registry sets the minimum approval requirement | F2 | MVP |
| [009](docs/adr/009-roles-and-self-approval.md) | Multi-user with Owner and Operator roles; no self-approval | F4 | MVP |
| [010](docs/adr/010-authentication-and-sessions.md) | Database-backed sessions with Argon2id password hashing | D7, F13 | MVP |
| [011](docs/adr/011-defer-secret-storage.md) | Secret storage and resolution are deferred | F8 | MVP |
| [012](docs/adr/012-backend-framework-nestjs.md) | NestJS 11 with the Express adapter | F11 | MVP |
| [013](docs/adr/013-frontend-react-vite-spa.md) | React + Vite SPA served by Caddy | D4 | MVP |
| [014](docs/adr/014-drizzle-orm.md) | Drizzle ORM | D5 | MVP |
| [015](docs/adr/015-postgresql-database-separation.md) | One PostgreSQL container, separate logical databases and users | D6 | MVP |
| [016](docs/adr/016-caddy-reverse-proxy.md) | Caddy reverse proxy with automatic HTTPS | D10 | MVP |
| [017](docs/adr/017-private-temporal-ui.md) | The Temporal UI stays private | F9 | MVP |
| [018](docs/adr/018-testing-stack.md) | Vitest, Temporal testing utilities, Testcontainers, Playwright | D8 | MVP |
| [019](docs/adr/019-phased-observability.md) | Observability is introduced in phases | D9 | MVP phase + later phase |
| [020](docs/adr/020-merge-container-architecture-doc.md) | Merge the container architecture into the deployment architecture | F12 | Documentation |
| [026](docs/adr/026-invite-based-onboarding.md) | Invite-based onboarding: Owner-issued, single-use invitation links *(amended by 027)* | Owner decisions 1–10 (2026-12-07) | MVP |
| [027](docs/adr/027-workspaces-and-self-service-signup.md) | Workspaces as the isolation boundary; self-service sign-up creates a new workspace | Owner task 2026-12-09 | MVP |

## 2. Modules and Data Boundaries

### ADR-002: Business modules and Worker Runtime

- **Context:** earlier documents list different module sets. The MVP needs one agreed list to define ownership, dependencies and tables.
- **Decision:** the business modules are **Identity, Workflow, Execution, Approvals and Audit**. The **Worker Runtime** is a separate process, not a business module.
- **Ruled out:** the README's nine-module list; approval handling inside Execution; treating the Worker Runtime as a business module.
- **Consequences:** each module owns its tables. Approvals still needs its data ownership, public interface and API surface described. Any other module requires a new ADR.

### ADR-003: No cross-module foreign keys

- **Context:** all modules share the ForgeOps database. Foreign keys between modules would couple schemas and migrations and make later extraction harder.
- **Decision:** no foreign keys between tables owned by different modules. Cross-module references use stored identifiers, immutable snapshots and module public interfaces. Foreign keys inside one module are unaffected.
- **Ruled out:** cross-module foreign keys; a separate database per module.
- **Consequences:** the database does not enforce referential integrity across modules, so the owning module validates references when they are written. Snapshots keep historical records meaningful.

### ADR-001: Worker result persistence

- **Context:** the Worker must not touch the database, yet activity results must reach Execution's records. Temporal retries can deliver the same result more than once.
- **Decision:**
  - The Worker Runtime does not access the ForgeOps application database.
  - Results go through a **Control Plane Task Queue**. An activity hosted in the API process updates Execution through Execution's public interface.
  - The idempotency key is `executionId + stepId + attempt`.
  - `attempt` is the **interpreter's logical step attempt**, not Temporal's retry counter. Infrastructure retries reuse the key; a new logical attempt creates a new one.
- **Ruled out:** direct database writes from the Worker; a separate HTTP endpoint; a message broker; using Temporal's attempt counter.
- **Consequences:** the Worker holds no database credentials; duplicate deliveries are harmless if applied idempotently; the API process also acts as a Temporal worker for that queue; the interpreter tracks the logical attempt number.

## 3. Workflow Definition and Execution

### ADR-004: Generic workflow interpreter

- **Context:** users define workflows as JSON and must not need to write or deploy Temporal code. A running execution must use exactly the version it started with.
- **Decision:** a **generic Temporal Workflow Interpreter** consumes immutable, versioned definition snapshots and executes only allowlisted activities. The secret-free snapshot is passed as the **workflow input**, with payload and history size limits enforced.
- **Ruled out:** one Temporal workflow implementation per ForgeOps workflow; passing only an identifier; arbitrary commands as steps.
- **Consequences:** one interpreter serves every definition. Snapshots are stored in Temporal history, so they must never contain secrets. Oversized definitions cannot run. Interpreter changes must respect deterministic replay.

### ADR-005: Server-assigned versions and pinning

- **Context:** client-set versions could collide or be reused, and an implicit "latest" could change what runs during a concurrent publish.
- **Decision:** the **server assigns** version numbers; they are not client-authored JSON data. Starting an execution **pins an explicit published workflow version ID**.
- **Ruled out:** a client-supplied `version` field; implicitly running the latest version.
- **Consequences:** versions are unique and ordered; the start request carries a published version ID; drafts cannot be executed.

### ADR-006: Sequential steps without `dependsOn`

- **Context:** the MVP supports only sequential execution, so `dependsOn` implies behaviour that does not exist and adds needless validation.
- **Decision:** `dependsOn` is **removed**. Step **array order** determines execution order. DAG dependencies are future scope.
- **Ruled out:** keeping `dependsOn` for a linear chain; DAG execution in the MVP.
- **Consequences:** simpler definitions and validation. Adding DAG execution later requires a new definition format version and a new ADR.

## 4. Approvals and Access Control

### ADR-007: Approval flow and outcomes

- **Context:** sensitive steps wait in `WAITING_FOR_APPROVAL`. The outcome of a rejection or a missing approval must be defined.
- **Decision:**
  - Approvals records the decision and calls Execution's public interface. **Execution signals Temporal.** The dependency is **Approvals → Execution**.
  - Rejection makes the execution **`FAILED`**, runs no later steps and audits the reason.
  - Approval timeout makes the execution **`TIMED_OUT`** and records an audit event.
- **Ruled out:** Approvals signalling Temporal directly; Execution depending on Approvals; mapping rejection to `CANCELLED`.
- **Consequences:** Temporal details stay inside Execution. Both outcomes are terminal, so running again needs a new execution.

### ADR-008: Minimum approval requirements

- **Context:** if workflow authors could lower the requirement of a sensitive activity, the safeguard could be bypassed.
- **Decision:** the **Activity Registry defines the minimum**. Workflow steps **may add** requirements and **cannot weaken** them.
- **Ruled out:** requirements defined only in the workflow; requirements defined only in the Registry.
- **Consequences:** validation rejects any step that lowers the minimum. The effective requirement is the Registry minimum plus step additions.

### ADR-009: Roles and self-approval

- **Context:** approval only protects an operation if the approver is not the requester, which needs more than one user.
- **Decision:** the MVP is **multi-user** with **Owner** and **Operator** roles. A user **cannot approve their own** sensitive, approval-required execution.
- **Ruled out:** a single-user MVP; configurable self-approval.
- **Consequences:** Identity supports multiple users and roles; approval checks compare approver with initiator.

> **Operational note:** only Owner currently holds `execution:approve`. A deployment with a single Owner cannot approve that Owner's own sensitive executions, so they will time out.

### ADR-010: Authentication and sessions

- **Context:** the MVP uses local email and password login in a same-origin browser SPA, and sessions must be revocable.
- **Decision:**
  - Custom lightweight, **database-backed sessions**.
  - Passwords hashed with **Argon2id**.
  - Cryptographically random **opaque token**; only its **hash** is stored.
  - Cookie is `Secure`, `HttpOnly`, `SameSite`, with **CSRF protection**.
  - **Idle expiry 30 minutes**, **absolute expiry 12 hours**, enforced server-side.
- **Ruled out:** stateless JWT access tokens; storing raw tokens; client-side-only expiry.
- **Consequences:** each authenticated request looks up the session; logout and password change revoke immediately; state-changing requests need a CSRF check.

### ADR-026: Invite-based onboarding

- **Context:** the owner wants a Sign Up path without public self-registration. Direct member creation makes the Owner choose, and know, the new user's password. There is no email provider ($0 budget).
- **Decision:**
  - Only an Owner (`member:manage`) creates, lists and revokes invitations; the Owner sets the email and role.
  - New Identity table `user_invitations`: 256-bit random token, only its SHA-256 hash stored; status derived, never stored; at most one open invitation per email (partial unique index).
  - `users_email_normalized_check` (`email = lower(btrim(email))`) on `users` and `user_invitations`, added by migration `0005_user_invitations.sql` after a count-only preflight that never rewrites existing emails.
  - The Owner copies a one-time link (`/invite#token=…`, token in the URL fragment); invitations expire after 72 hours by default (at most 7 days).
  - Acceptance creates the user and consumes the invitation in one transaction; no session is created.
  - At most 50 pending invitations, enforced by a transaction-scoped advisory-lock protocol; IP and token rate limits are per API instance.
- **Ruled out:** public self-registration; self-registration with approval; email delivery (for now); token in the query string; automatic sign-in after acceptance.
- **Consequences:** two new public endpoints (throttled, CSRF-protected, generic errors); direct member creation stays as a secondary path; terminal invitations may be purged by an operator command after one year.
- **Implementation:** Phases 1–4 (schema, service, public endpoints, UI, purge command) are implemented.
- **Amended by ADR-027:** public sign-up now exists but only creates a new workspace; invitations join the inviting Owner's workspace; the open-invitation index and the pending cap are per workspace.

### ADR-027: Workspaces and self-service sign-up

- **Context:** individuals should sign up on their own; teams join by invitation. Without a workspace model, a self-registered user would see every Owner's data.
- **Decision:**
  - New Identity table `workspaces`; every user belongs to exactly one workspace (`users.workspace_id`), and the role applies inside it.
  - `projects`, `workflows`, `executions`, `approval_requests`, `user_invitations` and `audit_events` (nullable for platform events) store `workspace_id`; every read and write is filtered by the caller's workspace on the server, and another workspace's resource answers `404` like a missing one.
  - `POST /auth/signup` creates a workspace, its Owner and a session in one transaction; a taken email is `409 EMAIL_TAKEN` and creates nothing; login rate limits and CSRF apply.
  - Migration `0006_workspaces.sql` moves all existing data into one "Default workspace", so existing users keep exactly what they had.
- **Ruled out:** sign-up into the shared space; sign-up with approval; many workspaces per user (deferred); PostgreSQL row-level security (deferred).
- **Consequences:** one more public endpoint; every new workspace-scoped query must take a workspace id. Open owner points: one workspace per email, no email verification, single-Owner workspaces cannot self-approve, per-workspace invitation cap.

## 5. Security

### ADR-011: Deferred secret storage

- **Context:** secrets must never reach logs, API responses or Temporal history. Secure storage and rotation is substantial work that the first activities may not need.
- **Decision:** secret storage and resolution are **deferred**. Initial allowlisted activities **must not require credentials**. Raw secrets are never placed in workflow inputs, histories or logs.
- **Ruled out:** encrypted secret storage in the MVP; credentials in workflow inputs.
- **Consequences:** a credentialed activity needs a secret management design and a new ADR first.

### ADR-017: Private Temporal UI

- **Context:** the Temporal UI shows histories, allows operational actions and is not protected by ForgeOps authentication.
- **Decision:** it is reachable only through localhost, a private network or an **SSH tunnel**. It is **not** exposed through Caddy.
- **Ruled out:** public exposure behind extra authentication.
- **Consequences:** operators tunnel to the server; Caddy has no route to the UI.

## 6. Technology Choices

### ADR-012: Backend framework

- **Context:** the TypeScript modular monolith needs clear module boundaries, dependency injection and solo-maintainer longevity.
- **Decision:** **NestJS 11** with the **Express adapter**.
- **Ruled out:** the Fastify adapter; a minimal framework without a module system.
- **Consequences:** each business module maps to a NestJS module; Express-compatible middleware handles cookies, sessions and CSRF.

### ADR-013: Frontend

- **Context:** an authenticated operator dashboard does not need server-side rendering or an extra frontend process.
- **Decision:** a **React + Vite** single-page application, with static assets **served by Caddy**.
- **Ruled out:** Next.js; serving the SPA from NestJS.
- **Consequences:** no frontend server process; one entry point for SPA and API; the SPA sends the CSRF token on state-changing requests.

### ADR-014: ORM

- **Context:** the API needs TypeScript data access and PostgreSQL migrations that respect module and database boundaries.
- **Decision:** **Drizzle ORM**.
- **Ruled out:** Prisma; TypeORM; a query builder or raw SQL only. The approval record gives no detailed reasons.
- **Consequences:** schemas live in TypeScript next to each module; migrations connect only as the ForgeOps database user.

### ADR-018: Testing stack

- **Context:** reliability behaviour, real PostgreSQL behaviour and the browser UI all need tests.
- **Decision:**

  | Tool | Used for |
  |---|---|
  | Vitest | Unit and integration tests |
  | Temporal testing utilities | Workflow and activity tests |
  | Testcontainers PostgreSQL | Tests against a real PostgreSQL instance |
  | Playwright | Browser end-to-end tests |

- **Ruled out:** Jest; mocked or in-memory databases for integration tests.
- **Consequences:** integration tests require Docker; interpreter tests can use Temporal's test environment.

## 7. Data, Deployment and Operations

### ADR-015: PostgreSQL database separation

- **Context:** ForgeOps and Temporal both need PostgreSQL on a single server, and ForgeOps must not touch Temporal's tables.
- **Decision:** the **same PostgreSQL container** with **separate logical databases and users**. ForgeOps migrations cannot modify Temporal databases.
- **Ruled out:** separate containers; one shared logical database.
- **Consequences:** PostgreSQL permissions enforce the boundary; one outage affects both systems; backups must include every logical database.

### ADR-016: Reverse proxy

- **Context:** only the reverse proxy exposes public ports, secure cookies need HTTPS, and manual certificates burden a solo operator.
- **Decision:** **Caddy** with **automatic HTTPS**.
- **Ruled out:** Nginx; Traefik.
- **Consequences:** Caddy manages certificates, serves the SPA and does not route to the Temporal UI.

### ADR-019: Phased observability

- **Context:** a full observability stack adds several containers, but the MVP still needs enough visibility to diagnose failures.
- **Decision:**
  - **MVP phase:** Pino structured JSON logs, health checks and the Temporal UI.
  - **Later phase** (not MVP scope, timing undecided): Prometheus, Grafana, Loki, OpenTelemetry.
- **Ruled out:** the full stack in the MVP.
- **Consequences:** logs must never contain secrets; the JSON format can later be shipped to Loki unchanged.

## 8. Documentation

### ADR-020: One deployment architecture document

- **Context:** container information exists in two documents that can drift apart.
- **Decision:** merge `CONTAINER_ARCHITECTURE.md` into `docs/DEPLOYMENT_ARCHITECTURE.md`, and remove the duplicate only in a later documentation correction task.
- **Ruled out:** keeping both; deleting the duplicate immediately.
- **Consequences:** both documents exist until that task runs. The deployment document currently sits at the repository root as [`DEPLOYMENT_ARCHITECTURE.md`](DEPLOYMENT_ARCHITECTURE.md), so the task must also resolve its location.

## 9. Open Points

These are **not decided**. Each needs an owner decision before the related implementation.

| Open point | ADR |
|---|---|
| Concrete Temporal payload and history size limits | 004 |
| How an approval request is created on entering `WAITING_FOR_APPROVAL`, and the approval timeout duration | 007 |
| How the deployment's own credentials (database users, configuration) are supplied | 011 |
| Behaviour when a record referenced across modules is deleted | 003 |

## 10. Documents Awaiting Correction

The ADRs record these conflicts and gaps. The listed documents have not yet been updated.

| Document | Issue | Conflicts with | ADR |
|---|---|---|---|
| `README.md` | Planned modules list | D2 | 002 |
| `README.md` | Next.js, Nginx, Vitest/Jest, Prometheus/Grafana in the stack | D4, D10, D8, D9 | 013, 016, 018, 019 |
| `docs/assets/architecture-overview.svg` | Extra modules, encrypted credentials | D2, F8 | 002, 011 |
| `docs/assets/workflow-run-lifecycle.svg` | "Rejected → run not started" | F3 | 007 |
| `MODULE_BOUNDARIES.md` | Single-user; no Approvals module | F4, D2 | 009, 002 |
| `docs/MODULE_DEPENDENCIES.md` | No Approvals → Execution dependency | F1, D2 | 007, 002 |
| `docs/DATA_ARCHITECTURE.md` | No Approvals tables | D2 | 002 |
| `docs/PRODUCT_VISION.md` | Single-user; configurable approval policies | F4, F2 | 009, 008 |
| `docs/SECURITY_DESIGN.md` | Configurable self-approval; multi-user listed as future | F4 | 009 |
| `docs/WORKFLOW_DEFINITION.md` | `version` field; `dependsOn` field and rule | F10, F14 | 005, 006 |
| `docs/API_DESIGN.md` | Execution start does not show the version ID | F10 | 005 |
| `DEPLOYMENT_ARCHITECTURE.md`, `docs/CONTAINER_ARCHITECTURE.md` | "Dedicated" Temporal storage / separate "Temporal DB" | D6 | 015 |
| `DEPLOYMENT_ARCHITECTURE.md` | Located at the repository root, not `docs/` | F12 | 020 |

## 11. Adding or Changing a Decision

1. Create a record in `docs/adr/` with the next free number, using this structure: Title, Status, Context, Decision, Alternatives Considered, Consequences, Related Decisions.
2. Get the project owner's approval before setting its status to `Accepted`.
3. Add it to the [ADR index](docs/adr/README.md) and to this summary.
