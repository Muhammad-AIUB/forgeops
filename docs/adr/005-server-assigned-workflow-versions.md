# ADR-005: Server-Assigned Workflow Versions and Execution Pinning

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** F10
- **Scope:** MVP

## Context

Published workflow versions are immutable, and each execution must reference the exact version it used (`docs/DATA_ARCHITECTURE.md` §4). If clients could set version numbers, two definitions could claim the same version, or a version could be reused. If starting an execution meant "latest version", a concurrent publish could change what runs.

## Decision

- The **server assigns workflow version numbers**.
- The version is **not client-authored JSON data**.
- Starting an execution **pins an explicit published workflow version ID**.

## Alternatives Considered

- **Client-supplied `version` field in the definition JSON.** Ruled out by F10.
- **Starting an execution against the latest published version implicitly.** Not chosen: F10 requires an explicit published version ID.

## Consequences

- Version numbers are unique and ordered by the server.
- The execution start request must carry a published workflow version ID.
- Draft versions cannot be executed.

## Related Decisions

- ADR-004 (D3, F5) — Interpreter consumes the pinned snapshot.
- ADR-006 (F14) — Definition structure.

## Notes on Existing Documents

- **Contradiction:** `docs/WORKFLOW_DEFINITION.md` §2 lists `version` as a field of the workflow definition, which reads as client-authored JSON data.
- **Gap:** `docs/API_DESIGN.md` §5 defines `POST /api/v1/workflows/:id/executions` without showing how the published version ID is supplied. §7 ("Every execution references a specific workflow version") is consistent.
