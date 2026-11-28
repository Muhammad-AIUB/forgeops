# ADR-006: Sequential Steps by Array Order; No `dependsOn` in MVP

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** F14
- **Scope:** MVP (DAG execution is future scope)

## Context

The MVP supports only sequential execution (`docs/WORKFLOW_DEFINITION.md` §3). A `dependsOn` field suggests DAG semantics that the MVP does not implement, and it needs extra validation rules that serve no purpose when execution is sequential.

## Decision

- `dependsOn` is **removed** from MVP workflow definitions.
- **Array order** of steps determines sequential execution.
- DAG dependencies are **future scope**.

## Alternatives Considered

- **Keep `dependsOn` and allow only a linear chain.** Not chosen: duplicates what array order already expresses.
- **Implement DAG execution in the MVP.** Not chosen: out of MVP scope.

## Consequences

- Definitions and validation are simpler; no dependency-reference validation is needed.
- Adding DAG execution later requires a new definition format version and a new ADR.

## Future Considerations (not accepted)

- DAG-based execution, parallel activities and conditional branching remain future items, as listed in `docs/WORKFLOW_DEFINITION.md` §7.

## Related Decisions

- ADR-004 (D3, F5) — Interpreter.
- ADR-005 (F10) — Server-assigned versions.

## Notes on Existing Documents

- **Contradiction:** `docs/WORKFLOW_DEFINITION.md` §2 lists `dependsOn` as a step field, and §5 requires "Dependencies must reference valid steps".
