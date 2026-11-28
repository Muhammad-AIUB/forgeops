# ADR-015: PostgreSQL Database Separation for ForgeOps and Temporal

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** D6
- **Scope:** MVP

## Context

Both ForgeOps and Temporal need PostgreSQL. The MVP is a single-server Docker Compose deployment, so running two PostgreSQL containers adds cost. ForgeOps must not query or modify Temporal's internal tables (`docs/DATA_ARCHITECTURE.md` §7).

## Decision

- ForgeOps and Temporal use the **same PostgreSQL container**.
- They use **separate logical databases** and **separate database users**.
- **ForgeOps migrations cannot modify Temporal databases.**

## Alternatives Considered

- **Separate PostgreSQL containers.** Not chosen: more resources and operations for a single server.
- **One logical database shared by both.** Not chosen: no isolation between ForgeOps and Temporal data.

## Consequences

- The ForgeOps database user has no privileges on Temporal databases, so the boundary is enforced by PostgreSQL permissions.
- Both systems share the container's resources and availability; one PostgreSQL outage affects both.
- Backups cover one container but must include all logical databases.

## Related Decisions

- ADR-003 (F7) — Module ownership inside the ForgeOps database.
- ADR-014 (D5) — Drizzle migrations.

## Notes on Existing Documents

- `docs/DATA_ARCHITECTURE.md` §1 ("single PostgreSQL database") refers to ForgeOps application data and is consistent.
- **Possible conflict:** `DEPLOYMENT_ARCHITECTURE.md` §5 says "Temporal persistence data must use dedicated persistent storage", and `docs/CONTAINER_ARCHITECTURE.md` lists "Temporal DB" as a separate component. Under D6, Temporal's data is a separate logical database in the same PostgreSQL container, not a separate container.
