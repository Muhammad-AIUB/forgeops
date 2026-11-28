# ADR-008: Activity Registry Defines Minimum Approval Requirements

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** F2
- **Scope:** MVP

## Context

Activities are registered in an Activity Registry controlled by the Worker Runtime (`docs/WORKFLOW_DEFINITION.md` §4). Some activities are sensitive. If workflow authors could lower the approval requirement of a sensitive activity, the approval safeguard could be bypassed through the workflow definition.

## Decision

- The **Activity Registry defines minimum approval requirements** for each activity.
- **Workflow steps may add** approval requirements.
- Workflow steps **cannot weaken** Registry requirements.

## Alternatives Considered

- **Approval requirements set only in the workflow definition.** Not chosen: a definition could remove a needed approval.
- **Approval requirements set only in the Registry, with no step-level additions.** Not chosen: F2 lets steps add stricter requirements.

## Consequences

- Workflow validation must reject any step that lowers the Registry minimum.
- The effective requirement of a step is the Registry minimum plus any step additions.

## Related Decisions

- ADR-007 (F1, F3) — Approval flow and outcomes.
- ADR-009 (F4) — Who may approve.

## Notes on Existing Documents

- **Possible conflict:** `docs/PRODUCT_VISION.md` §6 says "Approval policies will be configurable based on workflow requirements". Under F2, workflow-level configuration may only add requirements, never weaken them.
- `docs/WORKER_SECURITY_MODEL.md` §3 is consistent.
