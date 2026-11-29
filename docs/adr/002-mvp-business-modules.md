# ADR-002: MVP Business Modules and Worker Runtime

- **Status:** Accepted — **amended by [ADR-021](021-worker-runtime-outside-temporal.md)** (2026-11-30). The module list is unchanged.
- **Date recorded:** 2026-11-29
- **Decisions covered:** D2
- **Scope:** MVP

## Context

The API is a modular monolith. Earlier documents list different module sets: the README lists nine planned modules, while `MODULE_BOUNDARIES.md` lists four business modules plus the Worker Runtime. The MVP needs one agreed list so module ownership, dependencies and tables can be defined.

## Decision

- The MVP business modules are: **Identity, Workflow, Execution, Approvals, Audit**.
- The **Worker Runtime is a separate process**, not a business module.

## Alternatives Considered

- **The README's nine-module list** (adds Organizations, Projects, Deployments, Integrations, AI Gateway). Not adopted for the MVP. These remain product ideas, not accepted modules.
- **Approval handling inside the Execution module.** Not chosen: Approvals is its own module with an explicit dependency on Execution (ADR-007).
- **Treating the Worker Runtime as a business module.** Not chosen: the Worker executes activities and owns no business data.

## Consequences

- Each of the five modules owns its own tables (ADR-003, ADR-014).
- Approvals needs its own data ownership, public interface and API surface, which existing documents do not yet describe.
- Any other module requires a new ADR.

## Related Decisions

- ADR-001 (D1) — Worker Runtime does not access the database.
- ADR-003 (F7) — No cross-module-schema foreign keys.
- ADR-007 (F1, F3) — Approvals → Execution dependency.

## Notes on Existing Documents

- **Contradiction:** `README.md` "Planned modules" lists Identity, Organizations, Projects, Workflows, Deployments, Integrations, AI Gateway, Approvals, Audit. It has no Execution module and includes five modules outside D2.
- **Contradiction:** `docs/assets/architecture-overview.svg` shows "Identity & Orgs", "Projects", "Deployments", "Integrations" and "AI Gateway" in the control plane.
- **Gap:** `MODULE_BOUNDARIES.md`, `docs/MODULE_DEPENDENCIES.md` and `docs/DATA_ARCHITECTURE.md` do not include the Approvals module.

## Amendment (ADR-021, 2026-11-30)

The original decision above is kept unchanged for history.

- **Unchanged:** the five business modules, and "the Worker Runtime is a separate process, not a business module".
- **Added:** the Worker Runtime runs **outside Temporal**. It is an untrusted executor of allowlisted, credential-free activities. It has no Temporal, database or API credentials.
- **Added:** a second process, the **Control Plane Worker**. It is trusted, uses the same codebase as the API, and is not a business module. It runs the Temporal workflow interpreter and dispatches jobs to the Worker Runtime.

**Why:** the owner's stricter Worker Runtime security requirement (ADR-021, Context).
