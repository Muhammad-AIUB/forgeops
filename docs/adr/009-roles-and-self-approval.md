# ADR-009: Multi-User MVP Roles and Self-Approval Prohibition

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** F4
- **Scope:** MVP

## Context

Human approval only protects sensitive operations if the approver is someone other than the person who requested the operation. That requires more than one user. Earlier documents describe a single-user MVP and leave self-approval rules configurable.

## Decision

- The MVP is **multi-user** with **Owner** and **Operator** roles.
- A user **cannot approve their own sensitive approval-required execution**.

## Alternatives Considered

- **Single-user MVP.** Not chosen: self-approval prohibition needs at least two users.
- **Configurable self-approval.** Not chosen: F4 makes the prohibition fixed.

## Consequences

- Identity must support multiple users and role assignment in the MVP.
- Approval checks must compare the approver with the execution's initiator. `docs/DATA_ARCHITECTURE.md` §5 already records the triggering user on each execution.
- With the permission table in `docs/SECURITY_DESIGN.md` §3 (only Owner has `execution:approve`), a sensitive execution started by an Owner needs a different Owner to approve it. A deployment with only one Owner cannot approve that Owner's own sensitive executions; they will time out (ADR-007).

## Related Decisions

- ADR-007 (F1, F3) — Approval flow and timeout outcome.
- ADR-008 (F2) — Approval requirements.
- ADR-010 (D7, F13) — Authentication and sessions.

## Notes on Existing Documents

- **Contradiction:** `MODULE_BOUNDARIES.md` §7 states "Single-user self-hosted deployment initially".
- **Contradiction:** `docs/PRODUCT_VISION.md` §5 states the platform will initially be "single-user".
- **Contradiction:** `docs/SECURITY_DESIGN.md` §4 states "Self-approval rules must be configurable before production use", and §7 lists "Multi-user support" as a future improvement.
