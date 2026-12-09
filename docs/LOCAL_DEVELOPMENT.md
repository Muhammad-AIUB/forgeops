# ForgeOps — Local Development

This guide runs the whole ForgeOps stack on one Windows machine. It is a **local development setup only**. It does not describe a production deployment, which is still unresolved (README "Deployment model", `docs/VERCEL_FIRST_SPIKE_PLAN.md`).

## 1. What runs where

| Process | Command | Port | Trust | Holds |
|---|---|---|---|---|
| PostgreSQL 16 | Docker container `forgeops-dev-postgres` | 127.0.0.1:5432 | — | Application data |
| Temporal dev server | `temporal server start-dev` | 7233 (gRPC), 8233 (UI, local only — ADR-017) | — | Workflow history (in memory) |
| API | `npm run start -w @forgeops/api` | 127.0.0.1:3000 | Trusted | DB + Temporal client |
| Control Plane Worker | `npm run start:control-plane-worker -w @forgeops/api` | — | Trusted | DB + Temporal worker + dispatch signing key |
| Worker Runtime | `npm run start -w @forgeops/worker-runtime` | 127.0.0.1:4100 | **Untrusted** | Only its own signing key and the Control Plane public key |
| Web app | `npm run dev -w @forgeops/web` | 5173 (proxies `/api` to 3000) | Browser | Nothing secret |

## 2. Prerequisites

- Node.js **24.x** (pinned in `.nvmrc`, currently 24.23.0; maintenance LTS until 2028-04-30) and the npm bundled with it (npm 11). With nvm-windows: `nvm install 24.23.0` then `nvm use 24.23.0`.
- Rancher Desktop with the **dockerd (moby)** engine (spike plan §7.1). In each PowerShell session that uses Docker or Testcontainers:
  ```powershell
  $env:DOCKER_HOST = "npipe:////./pipe/docker_engine"
  ```
- Temporal CLI (verified: CLI 1.10.1, Server 1.32.2). The Temporal integration tests (`interpreter`, `dispatch-restart`,
  `reconciliation-temporal`) start their own ephemeral dev server from it: they use `TEMPORAL_CLI_PATH` if set, otherwise
  a `temporal` executable on `PATH`, and fail with an explicit message if neither exists. On macOS (Apple Silicon) the
  official release archive is `temporal_cli_1.10.1_darwin_arm64.tar.gz`; verify it against the release's `checksums.txt`,
  extract it to a folder of your choice and set `TEMPORAL_CLI_PATH` to the extracted `temporal` binary.

## 3. One-time setup

```powershell
npm install
```

```powershell
npm run keys:generate
```

The second command creates local-development Ed25519 key pairs in `.secrets/` (git-ignored). Key management is an open point of ADR-021; these keys are for local use only.

Create `apps/api/.env` from `.env.example` and set a local database password and the first Owner account:

```
DATABASE_URL=postgres://forgeops:<local password>@127.0.0.1:5432/forgeops
BOOTSTRAP_OWNER_EMAIL=owner@forgeops.local
BOOTSTRAP_OWNER_PASSWORD=<at least 12 characters>
BOOTSTRAP_OWNER_NAME=Local Owner
```

`apps/api/.env` is git-ignored. Never commit it.

Start PostgreSQL (data is kept in the `forgeops-dev-pgdata` volume):

```powershell
docker run -d --name forgeops-dev-postgres -e POSTGRES_USER=forgeops -e POSTGRES_PASSWORD=<local password> -e POSTGRES_DB=forgeops -p 127.0.0.1:5432:5432 -v forgeops-dev-pgdata:/var/lib/postgresql/data postgres:16-alpine
```

Build, migrate and create the first Owner (the seed does nothing if any user exists). The seed is optional: you can also create an account at `/signup`, which gives you a new workspace (ADR-027):

```powershell
npm run build
```

```powershell
npm run db:migrate -w @forgeops/api
```

```powershell
npm run db:seed -w @forgeops/api
```

## 4. Start the stack

Use one terminal per process:

```powershell
temporal server start-dev
```

```powershell
npm run start -w @forgeops/worker-runtime
```

This starts the Worker Runtime with a minimal environment under the Node.js permission model and listens about 10 s after start (restart fence). It refuses to start if `DATABASE_URL`, `TEMPORAL_*` or other control-plane settings reach it directly; `npm run start:unrestricted -w @forgeops/worker-runtime` runs it without the permission model for debugging only (refused in production). Only one Worker Runtime can run per machine: it holds loopback port 4101 as an instance lock and a second start is refused. See `docs/security/ADR-021-SECURITY-ASSESSMENT.md`.

```powershell
npm run start:control-plane-worker -w @forgeops/api
```

```powershell
npm run start -w @forgeops/api
```

```powershell
npm run dev -w @forgeops/web
```

Open http://localhost:5173 and sign in with the bootstrap Owner. **Settings → System** shows real health checks for the database, Temporal, the Control Plane Worker, the Worker Runtime and the Activity Registry.

Cookies use `Secure=false` on plain local HTTP (`COOKIE_SECURE=false`). Any HTTPS deployment must set `COOKIE_SECURE=true`.

## 5. Tests

| Suite | Command |
|---|---|
| Lint (ESLint, all workspaces + root scripts; one workspace: `npm run lint -w <name>`; details in `docs/CI.md` "Lint") | `npm run lint` |
| Contracts (unit) | `npm run test -w @forgeops/contracts` |
| API unit + integration (Testcontainers PostgreSQL; Temporal tests use the local `temporal.exe`) | `npm run test -w @forgeops/api` |
| Worker Runtime | `npm run test -w @forgeops/worker-runtime` |
| Web (Vitest + Testing Library) | `npm run test -w @forgeops/web` |
| Full-stack smoke test (stack from §4 running) | `node --env-file=apps/api/.env scripts/e2e-smoke.mjs` |
| Browser E2E, Playwright Chromium (stack from §4 running; once: `npx playwright install chromium`) | `npm run e2e -w @forgeops/web` |
| Account journeys only: sign-up, invitations, roles, workspace isolation, account switching (needs only PostgreSQL, the API and the web app; creates its own accounts, no env file) | `npm run e2e:accounts -w @forgeops/web` |

The smoke test needs `E2E_OPERATOR_PASSWORD` in `apps/api/.env` and creates its own users, project and workflows (prefixed `e2e-`).

## 6. Approval rule to remember

A sensitive step needs approval from an Owner who did **not** start the execution (ADR-009). With only one Owner, that Owner's own approval-gated executions time out (default 24 h, `APPROVAL_TIMEOUT_SECONDS`). Create a second Owner under **Team**.

## 7. Stopping and cleanup

Stop each process with Ctrl+C. The Temporal dev server keeps history in memory only. PostgreSQL data stays in the Docker volume:

```powershell
docker stop forgeops-dev-postgres
```
