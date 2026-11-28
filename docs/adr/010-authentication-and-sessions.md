# ADR-010: Authentication and Session Management

- **Status:** Accepted
- **Date recorded:** 2026-11-29
- **Decisions covered:** D7, F13
- **Scope:** MVP

## Context

The MVP uses local email and password login (`docs/SECURITY_DESIGN.md` §1). The frontend is a browser SPA served from the same origin through Caddy (ADR-013, ADR-016). Sessions must be revocable on logout and password change (`docs/SECURITY_DESIGN.md` §6).

## Decision

**D7 — Mechanism**

- **Custom lightweight, database-backed session.**
- Passwords hashed with **Argon2id**.
- Session token is a **cryptographically random opaque token**.
- **Only the token hash is stored.**
- Cookie is **Secure, HttpOnly, SameSite**, with **CSRF protection**.

**F13 — Expiry**

- **Idle expiry: 30 minutes.**
- **Absolute expiry: 12 hours.**
- Expiry is **enforced server-side**.

## Alternatives Considered

- **Stateless JWT access tokens.** Not chosen: D7 uses opaque, database-backed sessions that can be revoked by deleting the record.
- **Storing the raw session token.** Not chosen: D7 stores only the hash, so a database leak does not expose usable tokens.
- **Client-side-only expiry.** Not chosen: F13 requires server-side enforcement.

## Consequences

- Every authenticated request looks up the session by token hash and checks both expiry limits.
- Logout and password change can invalidate sessions immediately.
- State-changing requests need a CSRF check.
- Sessions live in the Identity module's tables.

## Related Decisions

- ADR-009 (F4) — Users and roles.
- ADR-013 (D4) — SPA frontend.
- ADR-016 (D10) — HTTPS through Caddy, needed for Secure cookies.

## Notes on Existing Documents

- `docs/SECURITY_DESIGN.md` §1 and §6 are consistent. It does not mention CSRF protection or the expiry values; this ADR adds them. No contradiction.
