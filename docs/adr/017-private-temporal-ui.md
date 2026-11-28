# ADR-017: Temporal UI Remains Private

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** F9
- **Scope:** MVP

## Context

The Temporal UI is part of MVP observability (ADR-019). It shows workflow histories and allows operational actions, and it is not protected by ForgeOps authentication.

## Decision

- The Temporal UI **remains private**, accessible through **localhost / private network** and an **SSH tunnel**.
- It is **not exposed publicly through Caddy**.

## Alternatives Considered

- **Expose the Temporal UI through Caddy behind extra authentication.** Not chosen: F9 keeps it off the public entry point.

## Consequences

- Operators reach the Temporal UI through an SSH tunnel to the server.
- The Caddy configuration must contain no route to the Temporal UI.

## Related Decisions

- ADR-016 (D10) — Caddy.
- ADR-019 (D9) — Temporal UI as MVP observability.

## Notes on Existing Documents

- `DEPLOYMENT_ARCHITECTURE.md` §4 ("Database and Temporal ports must not be publicly exposed") is consistent.
