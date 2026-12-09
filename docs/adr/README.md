# Architecture Decision Records

This directory records the accepted architecture decisions for ForgeOps. Each ADR states the decision, its context, the alternatives it rules out, and its consequences.

The decisions recorded here (D1–D10, F1–F14) were approved by the project owner before these records were written. The ADRs document them; they do not reopen them.

## How to read these records

- **Status** is `Accepted` for every ADR in this set. An ADR marked *amended by* keeps its original text for history. Its amendment section says what changed and why.
- **Decisions covered** lists the original decision IDs, so each decision can be traced back.
- **Scope** separates MVP decisions from documentation decisions. Anything labelled *Future Considerations (not accepted)* is not an accepted decision.
- **Alternatives Considered** lists the options each decision rules out. Where the approval record did not include detailed reasons, the ADR says so instead of inventing them.
- **Notes on Existing Documents** records places where current documents contradict or do not yet reflect a decision. Those documents were **not** changed in this task.

## Index

| ADR | Title | Decisions | Scope |
|---|---|---|---|
| [001](001-worker-result-persistence.md) | Worker results persisted through a Control Plane Task Queue *(amended by 021)* | D1, F6 | MVP |
| [002](002-mvp-business-modules.md) | MVP business modules and Worker Runtime *(amended by 021)* | D2 | MVP |
| [003](003-no-cross-module-foreign-keys.md) | No cross-module-schema foreign keys | F7 | MVP |
| [004](004-generic-temporal-workflow-interpreter.md) | Generic Temporal workflow interpreter and snapshot input *(amended by 021)* | D3, F5 | MVP |
| [005](005-server-assigned-workflow-versions.md) | Server-assigned workflow versions and execution pinning | F10 | MVP |
| [006](006-sequential-steps-without-dependson.md) | Sequential steps by array order; no `dependsOn` | F14 | MVP |
| [007](007-approval-flow-and-outcomes.md) | Approval flow and approval outcomes | F1, F3 | MVP |
| [008](008-approval-requirements-registry-minimum.md) | Activity Registry defines minimum approval requirements | F2 | MVP |
| [009](009-roles-and-self-approval.md) | Multi-user MVP roles and self-approval prohibition | F4 | MVP |
| [010](010-authentication-and-sessions.md) | Authentication and session management | D7, F13 | MVP |
| [011](011-defer-secret-storage.md) | Defer secret storage and resolution | F8 | MVP |
| [012](012-backend-framework-nestjs.md) | Backend framework: NestJS 11 with Express adapter | F11 | MVP |
| [013](013-frontend-react-vite-spa.md) | Frontend: React + Vite SPA served by Caddy | D4 | MVP |
| [014](014-drizzle-orm.md) | Drizzle ORM | D5 | MVP |
| [015](015-postgresql-database-separation.md) | PostgreSQL database separation for ForgeOps and Temporal | D6 | MVP |
| [016](016-caddy-reverse-proxy.md) | Caddy reverse proxy with automatic HTTPS | D10 | MVP |
| [017](017-private-temporal-ui.md) | Temporal UI remains private | F9 | MVP |
| [018](018-testing-stack.md) | Testing stack | D8 | MVP |
| [019](019-phased-observability.md) | Phased observability | D9 | MVP phase + later phase |
| [020](020-merge-container-architecture-doc.md) | Merge container architecture into deployment architecture | F12 | Documentation |
| [021](021-worker-runtime-outside-temporal.md) | Worker Runtime outside Temporal, with authenticated job dispatch from a trusted Control Plane Worker | P3-I | MVP (dispatch protocol details not yet approved) |
| [022](022-projects-and-notifications-modules.md) | Projects and Notifications modules *(amends 002)* | P4-A | MVP |
| [023](023-orchestration-reconciliation.md) | Reconciling executions whose orchestration workflow is gone *(Proposed)* | L4.4 | MVP |
| [024](024-nodejs-24-runtime.md) | Node.js 24 runtime | Production deployment | MVP |
| [025](025-dispatch-hardening.md) | Dispatch hardening: restart fence, key rotation, restricted Worker Runtime launch *(Proposed)* | ADR-021 security assessment | MVP |
| [026](026-invite-based-onboarding.md) | Invite-based onboarding *(amended by 027)* | Owner decisions 1–10 (2026-12-07) | MVP |
| [027](027-workspaces-and-self-service-signup.md) | Workspaces and self-service sign-up *(amends 026, 009)* | Owner task 2026-12-09 | MVP |

## Decision traceability

| Decision | ADR | | Decision | ADR |
|---|---|---|---|---|
| D1 | 001 | | F1 | 007 |
| D2 | 002 | | F2 | 008 |
| D3 | 004 | | F3 | 007 |
| D4 | 013 | | F4 | 009 |
| D5 | 014 | | F5 | 004 |
| D6 | 015 | | F6 | 001 |
| D7 | 010 | | F7 | 003 |
| D8 | 018 | | F8 | 011 |
| D9 | 019 | | F9 | 017 |
| D10 | 016 | | F10 | 005 |
| | | | F11 | 012 |
| | | | F12 | 020 |
| | | | F13 | 010 |
| | | | F14 | 006 |
| P3-I | 021 (amends 001, 002, 004) | | | |

## Existing documents that need correction

These contradictions are recorded in the ADRs and left for a later documentation correction task:

| Document | Conflicts with | ADR |
|---|---|---|
| `README.md` — planned modules list | D2 | 002 |
| `README.md` — Next.js, Nginx, Vitest/Jest, Prometheus/Grafana in stack | D4, D10, D8, D9 | 013, 016, 018, 019 |
| `docs/assets/architecture-overview.svg` — extra modules, encrypted credentials | D2, F8 | 002, 011 |
| `docs/assets/workflow-run-lifecycle.svg` — "rejected → run not started" | F3 | 007 |
| `MODULE_BOUNDARIES.md` — single-user; no Approvals module | F4, D2 | 009, 002 |
| `docs/MODULE_DEPENDENCIES.md` — no Approvals → Execution | F1, D2 | 007, 002 |
| `docs/DATA_ARCHITECTURE.md` — no Approvals tables | D2 | 002 |
| `docs/PRODUCT_VISION.md` — single-user; configurable approval policies | F4, F2 | 009, 008 |
| `docs/SECURITY_DESIGN.md` — configurable self-approval; multi-user as future | F4 | 009 |
| `docs/WORKFLOW_DEFINITION.md` — `version` field; `dependsOn` field and rule | F10, F14 | 005, 006 |
| `docs/API_DESIGN.md` — execution start does not show version ID | F10 | 005 |
| `DEPLOYMENT_ARCHITECTURE.md` / `docs/CONTAINER_ARCHITECTURE.md` — "dedicated" Temporal storage / separate "Temporal DB" | D6 | 015 |
| `DEPLOYMENT_ARCHITECTURE.md` — at repository root, not `docs/` | F12 | 020 |

## Open points (not decided by these ADRs)

None of these blocks the ADRs, but each needs an owner decision before implementation:

- Concrete Temporal payload and history size limits (ADR-004).
- How an approval request is created when an execution enters `WAITING_FOR_APPROVAL`, and the approval timeout duration (ADR-007).
- How the deployment's own credentials (database users, configuration) are supplied, given F8 defers workflow secret storage (ADR-011).
- Behaviour when a record referenced across modules is deleted (ADR-003).

## Adding a new ADR

Use the next free number and this structure: Title, Status, Context, Decision, Alternatives Considered, Consequences, Related Decisions. A new architecture decision requires the project owner's approval before its status is `Accepted`.
