# ADR-019: Phased Observability

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** D9
- **Scope:** MVP phase; later phase is not MVP scope

## Context

A full metrics, logging and tracing stack adds several containers to a single-server MVP. The MVP still needs enough visibility to diagnose failures.

## Decision

Observability is introduced in phases.

**MVP phase**

- **Pino** structured JSON logs.
- **Health checks.**
- **Temporal UI.**

**Later phase** (part of D9, not MVP scope; timing not decided)

- Prometheus, Grafana, Loki, OpenTelemetry.

## Alternatives Considered

- **Full Prometheus, Grafana, Loki and OpenTelemetry stack in the MVP.** Not chosen: deferred to the later phase.

## Consequences

- MVP diagnosis relies on structured logs, health checks and the Temporal UI.
- Logs must never contain secrets (ADR-011).
- Structured JSON logs can later be shipped to Loki without changing log format.

## Related Decisions

- ADR-011 (F8) — No secrets in logs.
- ADR-017 (F9) — Private Temporal UI.

## Notes on Existing Documents

- **Contradiction:** `README.md` "Proposed technology stack" lists "Prometheus, Grafana, and structured logs" without phasing. Under D9, Prometheus and Grafana are later-phase, not MVP.
