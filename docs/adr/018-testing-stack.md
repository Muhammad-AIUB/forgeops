# ADR-018: Testing Stack

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** D8
- **Scope:** MVP

## Context

ForgeOps must test reliability behaviour (retries, duplicate events, worker restarts — `README.md` engineering principles), real PostgreSQL behaviour and the browser UI.

## Decision

The testing stack is:

- **Vitest** — unit and integration tests.
- **Temporal testing utilities** — workflow and activity tests.
- **Testcontainers PostgreSQL** — tests against a real PostgreSQL instance.
- **Playwright** — browser end-to-end tests.

## Alternatives Considered

- **Jest** (listed with Vitest in `README.md`). Not chosen: D8 selects Vitest.
- **Mocked or in-memory database for integration tests.** Not chosen: D8 uses real PostgreSQL through Testcontainers.

## Consequences

- Integration tests need Docker available on the machine running them.
- Interpreter tests (ADR-004) can use Temporal's test environment instead of a full Temporal server.

## Related Decisions

- ADR-004 (D3, F5) — Interpreter.
- ADR-014 (D5) — Drizzle.

## Notes on Existing Documents

- **Minor contradiction:** `README.md` lists "Vitest/Jest + Playwright". D8 selects Vitest only.
