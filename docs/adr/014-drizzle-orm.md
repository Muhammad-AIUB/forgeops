# ADR-014: Drizzle ORM

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** D5
- **Scope:** MVP

## Context

The API needs a TypeScript data access layer and migrations for PostgreSQL. Each module owns its tables (ADR-003), and migrations must only touch the ForgeOps database (ADR-015).

## Decision

- The ORM is **Drizzle ORM**.

## Alternatives Considered

- **Prisma.** Not chosen.
- **TypeORM.** Not chosen.
- **A query builder or raw SQL only.** Not chosen.

(The approval record does not include detailed reasons for rejecting these options.)

## Consequences

- Table schemas are defined in TypeScript, so each module can keep its schema next to its code.
- Drizzle migrations must be configured to connect only with the ForgeOps database user (ADR-015).

## Related Decisions

- ADR-003 (F7) — No cross-module foreign keys.
- ADR-012 (F11) — NestJS.
- ADR-015 (D6) — Database separation.

## Notes on Existing Documents

- No existing document names an ORM. No contradiction.
