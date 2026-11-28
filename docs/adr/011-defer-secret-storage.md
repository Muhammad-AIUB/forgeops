# ADR-011: Defer Secret Storage and Resolution in the MVP

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** F8
- **Scope:** MVP (secret management is future scope)

## Context

Secrets must never appear in logs, API responses or Temporal workflow history (project constraints). Workflow definition snapshots are passed as Temporal input and stored in history (ADR-004). Building secure secret storage, injection and rotation is substantial work and is not needed if the first activities do not use credentials.

## Decision

- **Secret storage and resolution are deferred** in the MVP.
- **Initial allowlisted activities must not require credentials.**
- **Raw secrets are never placed** in workflow inputs, histories or logs.

## Alternatives Considered

- **Build encrypted secret storage in the MVP.** Not chosen: deferred by F8.
- **Pass credentials in workflow inputs.** Ruled out: inputs are stored in Temporal history.

## Consequences

- The first activity set is limited to operations that need no credentials.
- Adding a credentialed activity later requires a secret management design and a new ADR first.

## Future Considerations (not accepted)

- `docs/WORKER_SECURITY_MODEL.md` §6 lists "Secret injection and rotation" as a future improvement.

## Related Decisions

- ADR-004 (D3, F5) — Secret-free snapshot input.
- ADR-019 (D9) — Logging.

## Notes on Existing Documents

- **Possible conflict:** `docs/assets/architecture-overview.svg` shows "credentials stored encrypted", and `README.md` roadmap stage 5 lists "secret handling". These are concept and roadmap material; under F8, secret storage is not part of the MVP.
- **Open point:** F8 does not cover how the deployment's own configuration credentials (for example the database users from ADR-015) are supplied. `DEPLOYMENT_ARCHITECTURE.md` §6 "Secrets Management" is empty. This ADR does not decide it.
