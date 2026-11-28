# ADR-007: Approval Flow and Approval Outcomes

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** F1, F3
- **Scope:** MVP

## Context

Sensitive steps wait for human approval (`WAITING_FOR_APPROVAL` in `docs/EXECUTION_STATE_MACHINE.md`). The Approvals module (ADR-002) records decisions, while Execution owns execution status and is the only module that talks to Temporal through its adapter (`docs/MODULE_DEPENDENCIES.md`). The result of a rejection or of an approval that never arrives must be defined.

## Decision

**F1 — Flow and dependency**

- Approvals **records the decision** and **calls Execution's public interface**.
- **Execution signals Temporal.**
- Module dependency: **Approvals → Execution**.

**F3 — Outcomes**

- A **rejected approval** makes the execution **FAILED**. **No later steps run.** The **rejection reason is audited**.
- An **approval timeout** makes the execution **TIMED_OUT** and **records an audit event**.

## Alternatives Considered

- **Approvals signals Temporal directly.** Not chosen: Temporal access stays behind Execution.
- **Execution depends on Approvals.** Not chosen: F1 sets the direction Approvals → Execution.
- **Rejection cancels the execution (CANCELLED).** Not chosen: F3 maps rejection to FAILED.

## Consequences

- Only Execution sends signals to Temporal, keeping Temporal details out of Approvals.
- Rejection and timeout both end in terminal states; running again requires a new execution.
- Every rejection and timeout leaves an audit record.
- Not specified by these decisions: how an approval request is created when an execution enters `WAITING_FOR_APPROVAL`, and the approval timeout duration.

## Related Decisions

- ADR-002 (D2) — Approvals module.
- ADR-008 (F2) — Approval requirements.
- ADR-009 (F4) — Who may approve.

## Notes on Existing Documents

- **Contradiction:** `docs/assets/workflow-run-lifecycle.svg` labels the approval gate "rejected → audited, run not started". F3 says rejection makes the execution FAILED.
- **Gap:** `docs/MODULE_DEPENDENCIES.md` has no Approvals module and no Approvals → Execution dependency.
- `docs/EXECUTION_STATE_MACHINE.md` is consistent but does not state the rejection and approval-timeout transitions.
