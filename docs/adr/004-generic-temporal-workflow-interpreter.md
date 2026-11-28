# ADR-004: Generic Temporal Workflow Interpreter and Snapshot Input

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** D3, F5
- **Scope:** MVP

## Context

Users define workflows as versioned JSON definitions (`docs/WORKFLOW_DEFINITION.md`). Temporal provides durable orchestration. Users must not need to write or deploy Temporal code for each workflow, and workers must only run allowlisted activities (`docs/WORKER_SECURITY_MODEL.md`).

A running execution must use exactly the definition version it was started with. Temporal stores workflow input in its history, so whatever is passed as input is persisted by Temporal.

## Decision

**D3 — Interpreter**

- A **generic Temporal Workflow Interpreter** executes ForgeOps workflows.
- It consumes **immutable, versioned workflow definition snapshots**.
- It executes **only allowlisted activities**.

**F5 — Snapshot as input**

- The **immutable, secret-free workflow definition snapshot** is passed as the Temporal workflow input.
- **Payload and history size limits are enforced.**

## Alternatives Considered

- **A dedicated Temporal workflow implementation per ForgeOps workflow.** Not chosen: each new workflow would require code and a deployment.
- **Passing only an identifier and loading the definition inside the workflow.** Not chosen: F5 passes the snapshot itself as input.
- **Allowing arbitrary commands as steps.** Ruled out by project constraints: activities are allowlisted.

## Consequences

- One interpreter supports every workflow definition.
- The execution is tied to the exact snapshot it received, even if the workflow is later changed.
- Because the snapshot is stored in Temporal history, it must never contain secrets (ADR-011).
- Definitions larger than the enforced limits cannot be executed. The concrete limit values are not yet decided.
- Changes to the interpreter code must respect Temporal's deterministic replay of running executions.

## Related Decisions

- ADR-001 (D1, F6) — Result persistence and logical attempts.
- ADR-005 (F10) — Version pinning.
- ADR-006 (F14) — Sequential execution by array order.
- ADR-011 (F8) — No secrets in workflow inputs or history.

## Notes on Existing Documents

- No contradiction found. `docs/WORKFLOW_DEFINITION.md` §4 (Activity Registry) is consistent with this ADR.
