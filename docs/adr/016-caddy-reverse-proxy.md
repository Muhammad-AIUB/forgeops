# ADR-016: Caddy Reverse Proxy with Automatic HTTPS

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** D10
- **Scope:** MVP

## Context

Only the reverse proxy exposes public ports (`DEPLOYMENT_ARCHITECTURE.md` §4). Secure session cookies require HTTPS (ADR-010). For a solo-operated self-hosted server, manual certificate management is an operational burden.

## Decision

- **Caddy** is the reverse proxy, with **automatic HTTPS**.

## Alternatives Considered

- **Nginx** (listed in `README.md`). Not chosen: D10 selects Caddy.
- **Traefik.** Not chosen.

## Consequences

- TLS certificates are obtained and renewed by Caddy.
- Caddy also serves the SPA static assets (ADR-013).
- Caddy must not route to the Temporal UI (ADR-017).

## Related Decisions

- ADR-010 (D7, F13) — Secure cookies.
- ADR-013 (D4) — Static assets.
- ADR-017 (F9) — Temporal UI not exposed.

## Notes on Existing Documents

- **Contradiction:** `README.md` "Proposed technology stack" lists Nginx as the reverse proxy.
- `DEPLOYMENT_ARCHITECTURE.md` refers to a generic "Reverse Proxy" and is consistent.
