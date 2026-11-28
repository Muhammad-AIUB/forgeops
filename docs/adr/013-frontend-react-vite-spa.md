# ADR-013: Frontend — React + Vite SPA Served by Caddy

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** D4
- **Scope:** MVP

## Context

The dashboard is an authenticated operator interface. It does not need server-side rendering, and a separate Node.js frontend server would add another running process to the single-server deployment.

## Decision

- The frontend is a **React + Vite single-page application**.
- **Caddy serves the static assets.**

## Alternatives Considered

- **Next.js** (listed in `README.md`). Not chosen: D4 selects a static SPA.
- **Serving the SPA from the NestJS process.** Not chosen: D4 assigns static asset serving to Caddy.

## Consequences

- No frontend server process; the build output is static files.
- The SPA and the API are served through the same Caddy entry point (ADR-016).
- The SPA must send the CSRF token with state-changing requests (ADR-010).

## Related Decisions

- ADR-010 (D7, F13) — Session cookies and CSRF.
- ADR-016 (D10) — Caddy reverse proxy.

## Notes on Existing Documents

- **Contradiction:** `README.md` "Proposed technology stack" lists "Next.js + TypeScript" for the web application.
