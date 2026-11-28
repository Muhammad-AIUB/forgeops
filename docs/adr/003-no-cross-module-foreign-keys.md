# ADR-003: No Cross-Module-Schema Foreign Keys

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** F7
- **Scope:** MVP

## Context

All ForgeOps modules store data in the same ForgeOps database (ADR-015), but each module owns its tables and must not query another module's tables (`docs/DATA_ARCHITECTURE.md` §3). Database foreign keys between modules would couple their schemas and migrations, and would make later extraction of a module harder (`docs/MODULE_DEPENDENCIES.md` §6).

## Decision

- No foreign keys between tables owned by different modules.
- Cross-module references use **stored identifiers**, **immutable snapshots**, and **module public interfaces**.

Foreign keys between tables of the same module are not affected by this decision.

## Alternatives Considered

- **Foreign keys across module tables.** Not chosen: they couple module schemas and migrations.
- **Each module in its own database.** Not chosen: D6 places all ForgeOps data in one logical database (ADR-015).

## Consequences

- The database does not enforce referential integrity across modules. The owning module validates references through public interfaces when they are written.
- Historical records keep their meaning through snapshots even if the referenced data changes.
- Behaviour when a referenced record is deleted is not decided by this ADR.

## Related Decisions

- ADR-002 (D2) — Module list.
- ADR-004 (F5) — Immutable workflow definition snapshots.
- ADR-014 (D5) — Drizzle ORM schemas per module.
- ADR-015 (D6) — Database separation.

## Notes on Existing Documents

- `docs/DATA_ARCHITECTURE.md` and `MODULE_BOUNDARIES.md` §6 ("Required historical data may be stored as snapshots") are consistent with this ADR.
