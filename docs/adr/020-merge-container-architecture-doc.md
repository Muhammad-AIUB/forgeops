# ADR-020: Merge Container Architecture into Deployment Architecture

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** F12
- **Scope:** Documentation

## Context

Container information exists in two places: `docs/CONTAINER_ARCHITECTURE.md` (a short component table) and the "Container Architecture" section of the deployment architecture document. Two sources for the same information can drift apart.

## Decision

- Merge `CONTAINER_ARCHITECTURE.md` into `docs/DEPLOYMENT_ARCHITECTURE.md`.
- **Remove the duplicate only in a later documentation correction task.**

## Alternatives Considered

- **Keep both documents.** Not chosen: duplicate sources of truth.
- **Delete the duplicate immediately.** Not chosen: F12 defers removal to a later task.

## Consequences

- Until the correction task runs, both documents exist; `docs/DEPLOYMENT_ARCHITECTURE.md` is the intended single source.
- This ADR task does not move, merge or delete any file.

## Related Decisions

- ADR-015 (D6) — Database separation, which the merged document must reflect.

## Notes on Existing Documents

- **Location mismatch:** the deployment architecture document currently exists at the repository root as `DEPLOYMENT_ARCHITECTURE.md`, not at `docs/DEPLOYMENT_ARCHITECTURE.md` as F12 states. The correction task needs to resolve this.
- **Structure issue:** `DEPLOYMENT_ARCHITECTURE.md` contains two "## 2. Container Architecture" headings, and several sections (3, 6, 7, 8, 9, 10) are empty.
- `docs/CONTAINER_ARCHITECTURE.md` contains Bangla text in an otherwise English document set.
