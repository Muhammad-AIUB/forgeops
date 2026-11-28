# ADR-012: Backend Framework — NestJS 11 with Express Adapter

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** F11
- **Scope:** MVP

## Context

The API is a TypeScript modular monolith (project rules prefer TypeScript). The framework should support clear module boundaries, dependency injection and long-term maintenance by a solo developer.

## Decision

- The backend framework is **NestJS 11** with the **Express adapter**.

## Alternatives Considered

- **NestJS with the Fastify adapter.** Not chosen: F11 selects Express.
- **A minimal framework without a module system (plain Express or Fastify).** Not chosen: module boundaries would have to be built by hand.

## Consequences

- Each business module (ADR-002) maps to a NestJS module with an explicit public interface.
- Express-compatible middleware can be used for cookies, sessions and CSRF (ADR-010).
- The API process also hosts the Control Plane Task Queue activity (ADR-001).

## Related Decisions

- ADR-002 (D2) — Module list.
- ADR-014 (D5) — Drizzle ORM.

## Notes on Existing Documents

- `README.md` lists "NestJS + TypeScript" without a version or adapter. No contradiction.
