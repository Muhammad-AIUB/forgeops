# ADR-024: Node.js 24 Runtime

- **Status:** Proposed (2026-12-04). Implemented and verified locally; CI passed on all four jobs (run 47341184406, commit e0bae24). Becomes Accepted only when the owner approves Node.js 24 (the task suggested Node.js 22 as the initial target).
- **Date recorded:** 2026-12-04
- **Scope:** All workspaces, CI, local development, hosting
- **Relates to:** [ADR-013](013-frontend-react-vite-spa.md), [ADR-018](018-testing-stack.md)

## Context

The repository pinned Node.js 20.20 (`.nvmrc`, root `engines.node` `>=20.19.0 <21`, `@types/node` ^20). Two facts make that untenable:

- Node.js 20 reached end of life on **2026-04-30** (official release schedule, `nodejs/Release` `schedule.json`). It no longer gets security fixes.
- Vercel builds and runs only **22.x, 24.x and 26.x** (Vercel docs, "Supported Node.js versions"). A Node 20 project cannot build there, which blocks the Vercel-first deployment direction.

No ADR recorded the Node 20 choice; it lived in `IMPLEMENTATION_PLAN.md` §2 and `LOCAL_DEVELOPMENT.md`.

## Decision

Use **Node.js 24** everywhere:

- `.nvmrc` = `24.23.0` (CI reads it through `actions/setup-node` `node-version-file`).
- `engines.node` = `24.x` in the root, every workspace (`apps/web`, `apps/api`, `apps/worker-runtime`, `packages/contracts`) and the Temporal smoke test. Vercel reads `engines` from the project's Root Directory (`apps/web`) and uses its latest 24.x.
- `@types/node` = `^24.19.0`.

### Why 24 and not 22

| | Node.js 22 | Node.js 24 | Node.js 26 |
|---|---|---|---|
| Phase on 2026-12-04 | Maintenance LTS | Maintenance LTS | Active LTS (since 2026-10-28) |
| End of life | **2027-04-30** (under 5 months) | 2028-04-30 | 2029-04-30 |
| Vercel | Supported | Supported | Supported (default) |
| Dependency `engines` in the lockfile | All satisfied | All satisfied | Satisfied on paper; not tested |

Node 22 would need another runtime migration within five months. Node 26 is the newest LTS but has been LTS for only five weeks, and the native or engine-sensitive dependencies (Temporal core bridge, Testcontainers, Playwright, rolldown, `@node-rs/argon2`) have had less time on it. Node 24 gives 17 months of support with the least risk.

### Compatibility checked

- Every `engines.node` range in `package-lock.json` accepts 24 (the narrowest: ESLint `^20.19.0 || ^22.13.0 || >=24`, `@nestjs/throttler` `^20.19.0 || ^22.12.0 || >=24.0.0`, Vite/rolldown `^20.19.0 || >=22.12.0`).
- Temporal SDK 1.27.0 (`>= 20.3.0`), NestJS 11 (`>= 20`), Playwright 1.65 (`>=20`); the Temporal core bridge is a Node-API addon with prebuilt binaries, so it is not tied to one Node ABI.
- npm 11 (bundled with Node 24) no longer runs dependency install scripts unless approved. The skipped scripts (`esbuild`, `@swc/core`, `protobufjs`, `ssh2`, `cpu-features`) either only validate optional platform binaries or build optional native speedups; builds and tests pass without them (see Consequences).

## Alternatives Considered

- **Stay on Node 20.** Rejected: unsupported runtime, and Vercel cannot build it.
- **Node 22.** Workable, but end of life in April 2027.
- **Node 26.** Possible later; reconsider once its ecosystem has more time on it.

## Consequences

- Local development needs Node 24 (`nvm install 24.23.0`).
- Package upgrades that Node 20 ruled out (Vitest 5, React Router 8, jsdom 27+, nestjs-pino 5) become possible but are **not** part of this change.
- If a future dependency needs an install script, approve it explicitly (`npm install-scripts approve <pkg>`) rather than disabling the npm 11 default.
- Next runtime review before 2028-04-30.

## Related Decisions

None superseded. Updates `IMPLEMENTATION_PLAN.md` §2 and `LOCAL_DEVELOPMENT.md` §2.
