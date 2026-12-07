# ForgeOps — Production Deployment Guide

- **Status:** Preparation only. The hosting design is a proposal ([`DEPLOYMENT_ARCHITECTURE.md`](DEPLOYMENT_ARCHITECTURE.md)); Temporal, the Control Plane Worker and the Worker Runtime have **no host** under the $0 / no-VPS constraints. Steps marked **(not verified)** have not been run against a hosted environment.
- Operations after deployment: [`PRODUCTION_RUNBOOK.md`](PRODUCTION_RUNBOOK.md). Local stack: [`LOCAL_DEVELOPMENT.md`](LOCAL_DEVELOPMENT.md).

## 1. Release gate (required before any production deployment)

1. All four CI jobs green on the exact commit: Lint, Typecheck and unit tests, API integration tests, Full-stack smoke and browser E2E. A job shown as *skipped* is a failure for release purposes. (Inside the full-stack job, "Install Chromium" is skipped when the browser cache hits; that is expected.)
2. The commit is on `main` through a reviewed PR. `main` has **no branch protection** today; the owner should add the four jobs as required checks (Settings → Branches) so a failing commit cannot be merged.
3. Migrations in the release were applied to a staging copy first (§4).

## 2. Environment variables

Legend — **Build**: needed at build time · **Run**: needed at runtime · **Secret**: store only in the platform's secret store, never in Git or logs · **Public**: safe for the browser.

### Web (`apps/web`)
No variables. The SPA calls the API with relative `/api/v1/...` URLs, so it needs no API base URL and holds nothing secret. Do **not** add `VITE_*` variables containing secrets: everything in a Vite build is public.

### API and Control Plane Worker (`apps/api`, same configuration schema: `apps/api/src/common/config/config.ts`)

| Name | Purpose | Req. | Class | Example format | Used by |
|---|---|---|---|---|---|
| `NODE_ENV` | Must be `production` | Yes | Run | `production` | API, CPW |
| `PORT` | HTTP port | No (3000) | Run | `3000` | API |
| `HOST` | Bind address; loopback by default | No (`127.0.0.1`) | Run | `0.0.0.0` on a container platform | API |
| `LOG_LEVEL` | Pino level | No (`info`) | Run | `info` | API, CPW |
| `DATABASE_URL` | PostgreSQL URL; use TLS (`sslmode=require`) | Yes | Run, **Secret** | `postgres://USER:PASSWORD@HOST/DB?sslmode=require` | API, CPW, migrate, seed |
| `DATABASE_POOL_MAX` | Pool size per process | No (10) | Run | `5` | API, CPW |
| `COOKIE_SECURE` | `Secure` cookie flag; **startup fails in production unless `true`** | Yes | Run | `true` | API |
| `SESSION_IDLE_MINUTES` / `SESSION_ABSOLUTE_HOURS` | Session lifetime | No (30 / 12) | Run | `30` / `12` | API |
| `LOGIN_RATE_LIMIT_PER_MINUTE` | Login throttle | No (5) | Run | `5` (never raise in production) | API |
| `TRUST_PROXY` | Express `trust proxy`; set only behind a proxy that overwrites `X-Forwarded-For` | No (`false`) | Run | `1` behind exactly one trusted proxy | API |
| `TEMPORAL_ADDRESS` | Temporal frontend | Yes in prod | Run | `NAMESPACE.ACCOUNT.tmprl.cloud:7233` | API, CPW |
| `TEMPORAL_NAMESPACE` | Namespace | Yes in prod | Run | `forgeops-prod.ACCOUNT` | API, CPW |
| `TEMPORAL_ENABLED` | `false` disables execution start (503) | No (`true`) | Run | `true` | API |
| `TEMPORAL_TLS` | TLS to Temporal | Yes for any networked Temporal | Run | `true` | API, CPW |
| `TEMPORAL_API_KEY` | Temporal Cloud API key; implies TLS | If using API keys | Run, **Secret** | — | API, CPW |
| `WORKER_RUNTIME_URL` | Worker Runtime base URL (TLS + private network off localhost, ADR-021 §4.1) | Yes | Run | `https://worker-runtime.internal` | CPW |
| `DISPATCH_PRIVATE_KEY_PATH` | Ed25519 job-signing private key file | Yes (no default in production; checked at start-up) | Run, **Secret file** | `/run/secrets/control-plane-ed25519.pem` | CPW |
| `WORKER_RUNTIME_PUBLIC_KEY_PATH` | Verifies Worker Runtime results | Yes (no default in production; checked at start-up) | Run | `/run/secrets/worker-runtime-ed25519.pub.pem` | CPW |
| `WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH` | Previous Worker Runtime key, during a rotation only | No | Run | `/run/secrets/worker-runtime-ed25519.prev.pub.pem` | CPW |
| `APPROVAL_TIMEOUT_SECONDS` | Approval wait | No (86400) | Run | `86400` | API, CPW |
| `APPROVAL_SIGNAL_STUCK_AFTER_SECONDS` / `APPROVAL_SIGNAL_ATTENTION_ATTEMPTS` | Delivery attention thresholds | No (900 / 5) | Run | `900` / `5` | API, CPW |
| `APP_VERSION`, `GIT_COMMIT` | Shown by `/system/info` | No | Run | `0.1.0`, commit SHA | API |
| `BOOTSTRAP_OWNER_EMAIL` / `BOOTSTRAP_OWNER_NAME` | First Owner (seed only) | Seed only | One-off | `owner@example.com` | seed |
| `BOOTSTRAP_OWNER_PASSWORD` | First Owner password (≥ 12 chars); remove after seeding and change at first login | Seed only | One-off, **Secret** | — | seed |
| `E2E_OPERATOR_PASSWORD` | Test users in E2E | **Never in production** | Dev/test only | — | Playwright |

### Worker Runtime (`apps/worker-runtime/src/config.ts`)

| Name | Purpose | Req. | Class |
|---|---|---|---|
| `NODE_ENV` | `production` enables the fail-closed checks below | Yes | Run |
| `WORKER_RUNTIME_PORT` | Listen port (binds `127.0.0.1` only today) | No (4100) | Run |
| `CONTROL_PLANE_PUBLIC_KEY_PATH` | Verifies signed jobs | Yes (no default in production) | Run |
| `CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH` | Previous Control Plane key, during a rotation only | No | Run |
| `WORKER_RUNTIME_PRIVATE_KEY_PATH` | Signs results | Yes (no default in production) | Run, **Secret file** |

The Worker Runtime must receive **no other variable**: no `DATABASE_URL`, no Temporal setting, no API credential (ADR-021). Give it its own project/service and secret scope. Enforced in code (security assessment F-04, F-05):

- Start it with `npm run start -w @forgeops/worker-runtime` (minimal environment + Node.js permission model). In production it refuses to start without those restrictions.
- It refuses to start, in every mode, if `DATABASE_*`, `TEMPORAL_*`, `DISPATCH_*`, `BOOTSTRAP_*`, `POSTGRES_*`, libpq `PG*` credentials or `SESSION_SECRET` are present.
- It refuses one key pair for both directions.
- It listens about 10 s after start (restart fence, ADR-025 Proposed). Run **exactly one** instance: the runtime refuses a second instance on the same host or container (lock on loopback port 4101), but it cannot see other hosts or replicas, so the platform must be configured for one replica.
- The permission model is not a sandbox: production still needs a dedicated OS user or container and egress filtering (assessment R-01, R-02).

### Secret generation rules
- Generate production keys with `npm run keys:generate` on a trusted machine **into a directory outside the repository**, upload them to the host's secret store, then delete the local copies. Never reuse the development `.secrets/` keys.
- Generate passwords with a CSPRNG (for example `openssl rand -base64 24`) directly into the secret store; do not paste them into shell history or chat.
- Separate values per environment (preview, production).

## 3. Vercel (web and API)

Full guide: [`VERCEL_DEPLOYMENT.md`](VERCEL_DEPLOYMENT.md) (project settings, routing, variables per component, serverless behaviour, validation record, first-preview checklist). Summary:

1. One Vercel project serves the SPA and the API on one origin. Import `Muhammad-AIUB/forgeops`; **Root Directory** is the repository root (`.`). Configuration is the root `vercel.json`: install `npm ci --include=dev`, build `npm run build -w @forgeops/contracts && npm run build -w @forgeops/api && npm run build -w @forgeops/web`, output `apps/web/dist`, SPA fallback that never matches `/api/*`, function `api/index.js` (loads `apps/api/dist/vercel.js`; every `/api/*` path reaches it through the `/api/(.*)` rewrite, see [`VERCEL_DEPLOYMENT.md`](VERCEL_DEPLOYMENT.md) §2.1), security headers, immutable asset caching.
2. **Node.js version:** the repository pins Node.js 24 (`.nvmrc` 24.23.0, `engines.node` = `24.x`). Set the project's Node.js Version to 24.x as well.
3. Environment variables for the API function are listed in `VERCEL_DEPLOYMENT.md` §4 (a subset of §2 above). The web app needs none. `DISPATCH_*`, `WORKER_RUNTIME_*` and the signing keys never go on the Vercel project.
4. The Control Plane Worker, the Worker Runtime and Temporal **cannot run on Vercel Functions** and have no host yet; without them an execution cannot start or finish.
5. `apps/web/vercel.json` (Root Directory `apps/web`) remains the **web-only** configuration for a static preview with no API. The older cross-project proxy rewrite (`/api/:path*` to another origin) is no longer the proposed path.
6. Deploy a **preview** first; promote to production only after §1 and an end-to-end check (§5).

Login (owner action): `npx vercel login` in a terminal, then `npx vercel link` at the repository root. The assistant never enters credentials.

## 4. Database and migrations (not verified on a hosted database)

1. Create the production database and two roles if the provider supports it: a migration/owner role and a runtime role with DML only.
2. Use the provider's **direct** (non-pooled) URL for migrations, the pooled URL for the API.
3. Build, then run migrations once from a trusted machine or CI job:
   ```bash
   npm ci && npm run build
   DATABASE_URL=... node apps/api/dist/common/database/migrate.js
   ```
   (`npm run db:migrate` reads `apps/api/.env`; in production pass the variable through the secret store instead.)
4. Seed the first Owner once (`dist/common/database/seed.js`; it does nothing if any user exists), then remove `BOOTSTRAP_OWNER_PASSWORD`.
5. Never run `resetDatabase`/test helpers or drop statements against production. Migrations are forward-only; a failed migration is handled per the runbook.

## 5. Post-deployment verification checklist

Mark each **PASS / FAIL / BLOCKED** with evidence (URL, response code, screenshot); never PASS from code reading alone.

1. SPA loads, assets 200, no console errors. 2. `GET /api/v1/health` → `{"status":"ok"}` (liveness only) and `GET /api/v1/ready` → 200 `{"status":"ready"}` (503 `{"status":"not_ready"}` when PostgreSQL or Temporal is unreachable; use this one for platform health checks and uptime monitors). 3. `GET /api/v1/system/health` (signed in, `system:read`) → every component healthy (DB, Temporal, Control Plane Worker pollers, Worker Runtime, registry, signal delivery). 4. Login/logout, session survives reload, CSRF-less POST refused. 5. Operator cannot reach Owner-only routes (team, reconcile, signal retry). 6. Create → save draft → publish workflow; published version immutable. 7. Start execution → RUNNING → steps recorded. 8. Approval step pauses; approve resumes; reject fails; cancel cancels; pending approval cancelled when execution ends. 9. Reconciliation endpoint returns `workflow_running` for a live execution. 10. Audit events present. 11. Logs contain no secrets, cookies or passwords.

`scripts/e2e-smoke.mjs` automates most of 2–10 against a stack; run it only against a **test** environment with test accounts.
