# ForgeOps — Vercel Deployment (web + HTTP API)

- **Status:** Preparation. The web app and the HTTP API are **configured** for Vercel and verified **locally**. Nothing has been deployed, and nothing here has been run on Vercel itself. Items marked **(not verified on Vercel)** need a first preview deployment to confirm.
- **This is not a production design.** The hosting design is still a proposal ([`DEPLOYMENT_ARCHITECTURE.md`](DEPLOYMENT_ARCHITECTURE.md)); no ADR has been changed. **A complete ForgeOps deployment is not possible on Vercel Functions alone** (§7): Temporal, the Control Plane Worker and the Worker Runtime need other hosting.
- Related: [`PRODUCTION_DEPLOYMENT.md`](PRODUCTION_DEPLOYMENT.md) (all variables, migrations, verification checklist), [`PRODUCTION_RUNBOOK.md`](PRODUCTION_RUNBOOK.md), [`VERCEL_FIRST_ARCHITECTURE_EVALUATION.md`](VERCEL_FIRST_ARCHITECTURE_EVALUATION.md).

## 1. What is Vercel-ready and what is blocked

| Component | State | Detail |
|---|---|---|
| Web SPA (`apps/web`) | **Ready** (config + local build) | Static build, SPA fallback that never matches `/api/*`, security headers, immutable asset caching. |
| HTTP API (`apps/api`) as a Vercel Function | **Ready for a preview** (entry point written; verified locally only) | One function (`api/index.js`) that every `/api/*` path reaches through a rewrite (§2.1), same origin as the SPA. It is a Temporal *client* only. |
| PostgreSQL | **Blocked until provisioned** | A reachable, TLS, preferably pooled PostgreSQL is required. Not provisioned here. |
| Temporal | **Blocked** | No $0, card-free option exists ([`DEPLOYMENT_ARCHITECTURE.md`](DEPLOYMENT_ARCHITECTURE.md) §4). Not available from this repository. |
| Control Plane Worker | **Blocked, cannot run on Vercel Functions** | Long-running Temporal poller plus a 15 s tick; needs an always-on host (§7). |
| Worker Runtime | **Blocked, cannot run on Vercel Functions** | Long-running private HTTP service with its own secret scope (ADR-021). |

Consequence: with only the web app and the API on Vercel, a user can load the SPA, sign in and use everything that needs only PostgreSQL (projects, workflow definitions, team, audit). **Starting an execution needs Temporal, and finishing one needs the Control Plane Worker and the Worker Runtime.** Without them `/api/v1/ready` answers 503 and `/api/v1/system/health` reports Temporal as down (or unknown when `TEMPORAL_ENABLED=false`) and the Control Plane Worker as not polling. That is the intended, honest behaviour; nothing in the entry point pretends otherwise.

## 2. Topology: one Vercel project, same origin

```
Browser ──HTTPS──▶ Vercel project (Root Directory = repository root)
                     ├─ static SPA        apps/web/dist
                     └─ /api/*  ──rewrite──▶ Function  api/index.js ──▶ apps/api/dist/vercel.js (NestJS, same code as main.ts)
                                         │ TLS                    │ TLS + API key (client only)
                                         ▼                        ▼
                                    PostgreSQL               Temporal (separate hosting)
```

The SPA and the API are **one deployment on one origin**, so the session and CSRF cookies are first-party and `SameSite=Strict` keeps working (ADR-010). There is no cross-project proxy and no CORS.

Request routing (Vercel resolves the filesystem first, then the rewrites in order):

1. A static file in `apps/web/dist` (for example `/assets/index-….js`) is served directly.
2. `/api/<rest>`, at any depth, matches the first rewrite, `{ "source": "/api/(.*)", "destination": "/api/index?__forgeops_api_path=$1" }`, which sends it to the only function, `api/index.js`. Before NestJS sees the request, the handler restores the original URL (`/api/<rest>` plus the original query string) and removes `__forgeops_api_path` (`apps/api/src/vercel-routing.ts`, §2.1). Method, headers, cookies and body are not touched by a rewrite.
3. Any other path is rewritten to `/index.html` (React Router client routes). The rewrite source `/((?!api/).*)` **cannot match `/api/*`**, so the SPA fallback never swallows an API request, including a mistyped one (which gets the API's JSON 404).

`apps/web/vercel.json` is kept unchanged. It is the **web-only** configuration (Root Directory `apps/web`) for a static preview with no API, so it has no API rewrite. A unit test requires that its SPA fallback and headers stay identical to the root `vercel.json`, and that the root adds only the API rewrite.

### 2.1 Why a rewrite, and not a `[...path].js` file

The first preview deployment used a function file named `api/[...path].js`, on the assumption that it was a catch-all. It is not, in a project with `framework: null`: `[...name]` catch-all segments are a Next.js routing feature. Vercel's route generator for `api/` files (`packages/fs-detectors/src/detect-builders.ts` in the `vercel/vercel` repository) turns **every** bracketed segment into a single-segment match, `([^/]+)`. That is exactly what the deployment showed: `/api/test` reached NestJS (JSON 404), while `/api/test/nested`, `/api/v1/health`, `/api/v1/ready` and `/api/v1/auth/csrf` got Vercel's own 404.

The fix routes all of `/api/*` to one plain function file with a rewrite. One question was left open by Vercel's documentation: **which URL does a function see after a rewrite**, the original one or the destination? The docs do not say, and it could not be observed without a deployment. The design therefore does not depend on the answer:

- The rewrite carries the path below `/api/` in its own query parameter, `__forgeops_api_path`.
- `restoreApiUrl` (run on every request, before Express copies `req.url` into `originalUrl`):
  - if the path is already the original (anything but `/api`, `/api/index`), it only removes the parameter, so a value a client adds cannot switch the route;
  - if the path is the function's own, it rebuilds `/api/<value>`;
  - every other query parameter is kept byte for byte, in order; a URL without the parameter (local server, tests) is untouched;
  - dot segments, empty segments, backslash, NUL, `?`, `#`, invalid percent-encoding, or the parameter given twice are not guessed at: the request goes to the bare `/api`, which has no route, so the API answers its JSON 404.
- Choosing a path through the parameter grants nothing a client could not get by requesting that path directly. Authentication, CSRF and RBAC run in NestJS on the restored URL as before.

Unit tests apply the real `vercel.json` rewrite to a set of URLs (nested paths, trailing slash, encoded characters, query strings with empty and valueless parameters) and check that the original URL is restored from every delivery form the documentation leaves possible: the original URL with or without the parameter, and the destination URL with the original query before or after it, with the captured path raw or percent-encoded. Integration tests send those forms through the real handler and NestJS against PostgreSQL.

**Still to confirm on a preview (§9):** that Vercel keeps the original query string on a rewrite (the documentation does not say; every delivery form above assumes it does), and the result of the checks in the preview checklist. A path segment that itself contains an encoded `/` (`%2F`) or `&` (`%26`) may not survive the trip through the query parameter; no ForgeOps route uses such segments.

## 3. Vercel project settings

Committed in the root [`vercel.json`](../vercel.json); set the rest in the dashboard.

| Setting | Value | Source |
|---|---|---|
| Root Directory | `.` (repository root) | Dashboard |
| Framework Preset | Other (`framework: null`) | `vercel.json` |
| Install Command | `npm ci --include=dev` | `vercel.json` |
| Build Command | `npm run build -w @forgeops/contracts && npm run build -w @forgeops/api && npm run build -w @forgeops/web` | `vercel.json` |
| Output Directory | `apps/web/dist` | `vercel.json` |
| Node.js Version | `24.x` (the repository pins it in root and workspace `engines`; set the project value as well so both agree) | Dashboard |
| Function max duration | 30 s for `api/*.js` (matches the one function file, `api/index.js`; a unit test checks it) | `vercel.json` |
| Function region | The region closest to the database (not set in `vercel.json`; it depends on the provider the owner picks) | Dashboard |
| Include files outside Root Directory | Not needed (Root Directory is the repository root) | — |

Why the API is compiled with `tsc` first: Vercel's own TypeScript transform drops the decorator metadata NestJS needs. The build command therefore produces `apps/api/dist`, and the function file is a one-line CommonJS shim that loads `apps/api/dist/vercel.js`. Vercel traces the shim's `require` and bundles only what it reaches.

`.vercel/` is git-ignored: `vercel link` and `vercel pull` write project ids and pulled environment values there.

## 4. Environment variables

All of them are set in the Vercel project (Settings → Environment Variables), scoped per environment (Production / Preview / Development) with **different values per scope**, and never committed. `vercel.json` carries no `env`.

### 4.1 On the Vercel project (the API function)

| Name | Value / format | Secret | Notes |
|---|---|---|---|
| `NODE_ENV` | `production` | No | Turns on the production checks below. |
| `DATABASE_URL` | `postgres://USER:PASSWORD@HOST/DB?sslmode=require` | **Yes** | Use the provider's **pooled** URL for the function (§5). |
| `DATABASE_POOL_MAX` | start at `5` | No | Per function instance. Keep (instances × this value) below the pooler's limit. A sizing guess, not measured. |
| `COOKIE_SECURE` | `true` | No | **Start-up refuses `NODE_ENV=production` without it.** |
| `TRUST_PROXY` | `1` | No | One trusted hop (Vercel). Without it the client IP is Vercel's internal address and the login rate limit lumps every user into one bucket. **(not verified on Vercel)**: confirm on a preview that two clients on different networks get separate buckets. |
| `TEMPORAL_ADDRESS` | `NAMESPACE.ACCOUNT.tmprl.cloud:7233` | No | |
| `TEMPORAL_NAMESPACE` | `forgeops-prod.ACCOUNT` | No | |
| `TEMPORAL_TLS` | `true` | No | Required for any networked Temporal. |
| `TEMPORAL_API_KEY` | Temporal Cloud API key | **Yes** | Implies TLS. Namespace-scoped. |
| `LOGIN_RATE_LIMIT_PER_MINUTE` | default `5`; never raise in production | No | See the limitation in §6. |
| `SESSION_IDLE_MINUTES`, `SESSION_ABSOLUTE_HOURS` | defaults `30`, `12` | No | |
| `INVITATION_TTL_HOURS`, `INVITATION_MAX_PENDING` | defaults `72` (1–168), `50` | No | ADR-026 §5, §8. The pending cap is enforced in the database transaction (advisory lock), so it is global across instances. |
| `INVITATION_RATE_LIMIT_PER_MINUTE`, `INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES` | defaults `10`, `5` | No | ADR-026 §8: public `POST /auth/invitations/preview` and `/accept`, per client IP per minute and per token (SHA-256) per 15 minutes, preview and accept counted together. In memory, **per instance**, like the login limits (see §6). |
| `APPROVAL_TIMEOUT_SECONDS`, `APPROVAL_SIGNAL_STUCK_AFTER_SECONDS`, `APPROVAL_SIGNAL_ATTENTION_ATTEMPTS` | defaults | No | **Must equal the Control Plane Worker's values** (both processes read them). |
| `APP_VERSION`, `GIT_COMMIT` | optional | No | Shown by `/system/info`. Vercel's `VERCEL_GIT_COMMIT_SHA` cannot be mapped inside `vercel.json`; set `GIT_COMMIT` by hand or leave it empty. |
| `LOG_LEVEL` | default `info` | No | |

The web app needs **no variable**. It calls `/api/v1/...` with relative URLs and holds nothing secret. Do not add `VITE_*` variables with secrets: everything in a Vite build is public.

### 4.2 Never on the Vercel project

| Name | Belongs to | Why it must not be on Vercel |
|---|---|---|
| `DISPATCH_PRIVATE_KEY_PATH` | Control Plane Worker | The API never dispatches and never signs. Keeping the private key off the HTTP surface is the point of ADR-021. |
| `WORKER_RUNTIME_PUBLIC_KEY_PATH`, `WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH` | Control Plane Worker | Same. |
| `WORKER_RUNTIME_URL` | Control Plane Worker | Unused by the API. Leave it unset: the default loopback value passes validation and is never called. |
| `CONTROL_PLANE_PUBLIC_KEY_PATH`, `WORKER_RUNTIME_PRIVATE_KEY_PATH`, `WORKER_RUNTIME_PORT` | Worker Runtime | The Worker Runtime must hold no database, Temporal or API credentials and needs its own secret scope (separate host or project). |
| `BOOTSTRAP_OWNER_*` | One-off seed run | Set only for the seed, then removed. |
| `E2E_*` | Tests | Never in production. |

## 5. Serverless behaviour of the entry point

Implemented in [`apps/api/src/vercel.ts`](../apps/api/src/vercel.ts), with the shim in [`api/index.js`](../api/index.js) and the URL restoration in [`apps/api/src/vercel-routing.ts`](../apps/api/src/vercel-routing.ts) (§2.1). It is a composition root like `main.ts`: same `AppModule`, same `configureApp` pipeline (body limit, cookies, security headers, trust proxy, global prefix). **Authentication, cookies, CSRF, RBAC and the API contracts are untouched.**

- **Initialisation.** Nest starts once per function instance, on the first request. The promise is cached, so concurrent cold-start requests share one start. A failed start (for example an invalid variable) is **not** cached: that request gets `503` in the standard error envelope (`API_UNAVAILABLE`, no internal detail) and the next request retries. `abortOnError: false` makes a failed start reject instead of calling `process.exit(1)`. Start-up errors are logged by message only; configuration errors name the variable, never its value.
- **No worker.** The entry point calls `init()`, never `listen()`, and imports nothing from `orchestration/worker/`, `@temporalio/worker` or the Worker Runtime. A unit test walks the import graph and fails if that changes (ADR-021: never merge the Control Plane Worker into another process without a security analysis).
- **Database connections.** One `pg` pool per instance, reused across requests (`DATABASE_POOL_MAX` per instance). The entry point calls `attachDatabasePool` (`@vercel/functions`), which keeps the instance alive until idle connections are released so a suspended instance does not leak them, and registers an `error` listener so a connection dropped by a serverless database does not crash the instance. Use the provider's pooled endpoint for the API and the direct endpoint for migrations. See §5.2 for what was measured and the sizing rule. **(`attachDatabasePool` not verified on Vercel.)**
- **Approval signals.** After an approval decision commits, the API starts one Temporal signal attempt in the background as a latency optimisation. On a function that work could be frozen with the instance, so the entry point keeps the instance alive with `waitUntil` until the attempt settles, bounded to 12 s. **`waitUntil` is never the durability mechanism.** The committed PostgreSQL outbox row (`approval_requests.signal_delivered_at`, `signal_attempts`, `signal_last_attempt_at`, `signal_last_error`) is the only source of truth: it is written in the decision's own transaction, it is marked delivered only after Execution confirms the outcome, and the **Control Plane Worker's** scan redelivers it (§7). If `waitUntil` is ignored, runs out, or the instance is frozen or killed, nothing is lost; the signal is delivered later by the worker. See §5.1 for the failure modes that were exercised. **(`waitUntil` not verified on Vercel.)**
- **Limits.** Vercel's request body limit is 4.5 MB; the API accepts at most 512 kB of JSON. Max duration is 30 s.

### 5.1 Approval signal delivery: failure modes exercised

Test file: `apps/api/test/vercel/vercel-approval-delivery.int.test.ts` (real PostgreSQL container, real `TemporalClientGateway` class in the function instances; a second in-process app with a fake gateway plays the Control Plane Worker and calls `redeliverPendingDecisions`, which is what the worker's 15 s tick calls). Invariant checked in every scenario: the decision is committed once, the audit trail has one `approval.approved`, and the signal reaches Temporal at least once and is harmless if repeated.

| Scenario | What was done | Result |
|---|---|---|
| Normal | Approve through the function | One `waitUntil` per request; signal sent once; outbox `delivered`, 1 attempt. |
| Temporal unreachable | Real gateway against a port with nothing listening | `200` in under 3 s (the response never waits for Temporal); the instance is held until the failed attempt is recorded (`signal_last_error = TEMPORAL_UNAVAILABLE`, row undelivered); the worker later delivers it from PostgreSQL alone. |
| Temporal hangs | Real gateway against a server that accepts TCP and never answers; `waitUntil` budget lowered to 1.5 s | `200` is not delayed; the `waitUntil` promise settles at about the budget while the attempt is still running (row claimed, undelivered); after the instance is closed the worker delivers it. |
| Function frozen or killed with the signal in flight | Signal never completes; instance closed | Row stays claimed and undelivered; the worker leaves a freshly claimed row alone, then delivers exactly one signal once the claim is older than the backoff. |
| Function killed after commit, before any claim | The post-commit claim is made to fail | Row committed, `signal_attempts = 0`; the worker delivers it. |
| Temporal returns an error | Client error, then the worker also fails, then recovers | Stable error code recorded, never marked delivered, retried with backoff until it succeeds. |
| Duplicate request | The same approval sent at once to two function instances, then again later | One `200`, one `409 APPROVAL_ALREADY_DECIDED`; one audit event; one signal. |
| Duplicate signal | Signal sent, but the "delivered" marker write fails (instance died between the two) | The worker sends the same decision again; nothing else changes; delivered rows are never claimed again. |

Limits of this evidence: it runs in one Node process against a container. It shows the application never depends on `waitUntil` for correctness. It does **not** show how Vercel actually freezes or kills an instance, how long it keeps one alive after `waitUntil`, or Temporal Cloud behaviour. The worker leg is exercised by calling the same service method the worker calls, not by running the worker.

### 5.2 Database connections under serverless reuse and concurrency

Test file: `apps/api/test/vercel/vercel-runtime.int.test.ts`; server-side connections were counted in `pg_stat_activity` (`application_name = 'forgeops-api'`) while load ran.

- **Bounded per instance.** With `DATABASE_POOL_MAX=3`, 60 concurrent authenticated requests were all served and the peak number of server-side connections never exceeded 3. Sequential requests reuse the same connections. Closing the instance leaves none.
- **Sizing rule.** Total connections are bounded by (number of live function instances) × `DATABASE_POOL_MAX`. Three instances with `DATABASE_POOL_MAX=2` peaked at no more than 6. Vercel can run many instances at once, so choose `DATABASE_POOL_MAX` so that (expected peak instances × value) stays below the pooler's client limit, and use the provider's pooled endpoint (a pooler multiplexes; the direct endpoint does not). The instance count under real traffic is **not** known here.
- **Saturation behaviour (configured, not measured under load).** A request that finds every pooled connection busy waits; the pool is configured with `connectionTimeoutMillis = 5000` (`database.module.ts`). Keep the pool large enough that a normal burst does not wait that long.
- **`attachDatabasePool`.** Read from `@vercel/functions` 3.12.1: it accepts a `pg` pool, wraps `pool.connect`, and on every client release asks Vercel (through `waitUntil`) to keep the instance alive for the pool's idle timeout plus 100 ms. It only does anything when `VERCEL_URL` and `VERCEL_REGION` are set and a request context exists; elsewhere it is a no-op, so it cannot be observed by an ordinary local run. The test therefore supplies those variables and a request context with the same global symbol Vercel uses, and runs the **real** helper: the pool is accepted (an unsupported pool type would throw at start-up), idle-release holds are registered, and when the last hold resolves the idle connections are gone. That proves the code is compatible with the helper's documented contract. It does not prove what Vercel does with the registered promises.
- **Dropped connections.** Terminating the idle backends from the server side (a pooler restart, serverless scale-to-zero) does not crash the instance; the next request opens a new connection.

### 5.3 Browser-facing behaviour

Covered by `vercel-handler.int.test.ts` and `vercel-runtime.int.test.ts` (and a static check in `vercel.test.ts`): `Secure; HttpOnly; SameSite=Strict` session cookie, CSRF cookie readable by the SPA, no `Domain` attribute (host-only, first-party), `403 CSRF_INVALID` without or with a wrong header, a session started on one instance valid on a freshly started and on concurrent instances (the session lives in PostgreSQL), logout requiring CSRF and then invalid on every instance (the server-side session is revoked, not only the cookie dropped), no CORS permission headers and no preflight allowance for a foreign `Origin`, and a web client that only uses the relative `/api/v1` prefix with `credentials: 'same-origin'`. The browser itself (cookie handling over real HTTPS, one origin for SPA and API) is **not** exercised here; it needs the preview deployment.

## 6. Security notes and known limitations

- **Login throttling is per instance.** The three login buckets (`@nestjs/throttler`) are held in memory. Behind several function instances each instance counts on its own, so the effective limit grows with the instance count. This is how the code already behaved with more than one API process; serverless makes it more visible. A shared store would be a code change and a new component; it needs the owner's decision and is **not** made here. Keep `LOGIN_RATE_LIMIT_PER_MINUTE` at its default and rely on Argon2id plus the per-account bucket.
- **`TRUST_PROXY`** must be exactly the number of trusted hops. Too high lets a client spoof its IP; unset (`false`) puts everyone in one bucket.
- **Secrets.** Store `DATABASE_URL` and `TEMPORAL_API_KEY` as Secret-type variables. The API logger redacts cookies, `Authorization`, the CSRF header, `Set-Cookie` and password fields (`apps/api/src/common/logging/logger.ts`; the local run showed `cookie` as `[redacted]`). It also redacts the Vercel platform credentials that reach the function with every request: the Deployment Protection bypass secret (`x-vercel-protection-bypass`, as a header, in `req.query` and in the logged URL), `x-vercel-oidc-token`, `x-vercel-proxy-signature` and `forwarded` (its `sig=` field repeats the proxy signature). The first production logs showed the OIDC token and the proxy signature in full before this change. The entry point flushes Nest's start-up log buffer after `init()`: Nest flushes it only in `listen()`, so without this every application log, the exception filter's `Unhandled error` included, stayed in memory and never reached the function logs. Do not run `vercel pull` into a shared folder; the pulled files hold the values.
- **Preview deployments** should be kept behind Vercel Authentication (available on all plans) and must use a **separate database and Temporal namespace** from production.
- **Vercel Hobby** is limited to personal, non-commercial use ([`DEPLOYMENT_ARCHITECTURE.md`](DEPLOYMENT_ARCHITECTURE.md) §4).
- **Function egress IPs are dynamic** unless a paid add-on is bought, so Temporal and the database must be protected by credentials and TLS (API key or mTLS), not by IP allow-lists.
- The Temporal UI is never exposed by ForgeOps (ADR-017).

## 7. What still needs separate hosting

| Component | Why it cannot be a Vercel Function | Needs |
|---|---|---|
| Temporal service | Durable, always-on service with history storage and gRPC on 7233. | Temporal Cloud (card, usage-billed) or a self-hosted server on an always-on host with persistent storage. |
| Control Plane Worker | A Temporal worker long-polls the task queue for the life of the process and runs a 15 s tick (approval signal redelivery, reconciliation, approval cleanup). A function ends at its max duration and cannot poll or tick. Without it, executions never run and an approval signal whose first attempt failed is **never** redelivered. | An always-on process with outbound access to PostgreSQL and Temporal, holding the dispatch private key. |
| Worker Runtime | Long-running HTTP server that receives signed one-time jobs; it binds to loopback today and ADR-021 §4.1 requires TLS and a private network off localhost. Its secret scope must not include database or Temporal credentials. | Its own always-on host or project, TLS, private networking, one instance, a dedicated OS user or container, egress filtering (`docs/security/ADR-021-SECURITY-ASSESSMENT.md`). |
| PostgreSQL | Persistent store. | A managed PostgreSQL reachable from Vercel and from the Control Plane Worker. |

None of these is solved by this change. Under the owner's current constraints ($0, no VPS) no host for the first three has been found ([`DEPLOYMENT_ARCHITECTURE.md`](DEPLOYMENT_ARCHITECTURE.md) §3–§4). **Do not describe ForgeOps as production-deployable until the owner has approved hosting for them.**

## 8. Database and migrations

Unchanged from [`PRODUCTION_DEPLOYMENT.md`](PRODUCTION_DEPLOYMENT.md) §4. The Vercel build holds no database credentials and **runs no migration**. Run migrations from a trusted machine or CI job with the direct (non-pooled) URL, then seed the first Owner once.

## 9. Validation record

Run on Node.js 24.23.0 (the repository pin; the default shell here is 20.20, so every command below was run with 24.23.0 first on `PATH`).

| Check | Result |
|---|---|
| `npm run build` for contracts, API (`tsc`) and web | Pass |
| API typecheck, API lint, root lint (including `api/`) | Pass |
| Unit tests for the entry point, `vercel.json` and the web client's same-origin use (`apps/api/src/vercel.test.ts`, 12 tests) | Pass |
| Integration tests for the entry point against a PostgreSQL container (`apps/api/test/vercel`, 21 tests in 3 files: handler 6, approval signal delivery 8 (§5.1), runtime and connections 7 (§5.2, §5.3)) | Pass |
| Complete suite, `npm test` at the repository root on Node 24.23.0, run in the foreground with the exit code written to the log by the shell: **exit 0**. Contracts 26/26, API 556/556 (38 files), web 60/60, worker-runtime 79/79; 721 tests, 0 failures. (Error and warning lines in the log come from tests that inject failures on purpose.) | Pass |
| `npm run typecheck`, `npm run lint` (all workspaces and the root), `npm run build` | Exit 0 each |
| Compiled `dist` + the former `api/[...path].js` shim behind a local harness that emulates Vercel's routing order using the real `vercel.json` rewrite (13 checks). Earlier run; that harness assumed `[...path]` was a catch-all, which the first deployment disproved (§2.1). | Pass (superseded) |
| `@vercel/nft` trace of the shim (the file tracer Vercel uses) | 1,864 files, about 10 MB, includes `apps/api/dist/vercel.js`; contains no `@temporalio/worker`, no `control-plane-worker`, no Worker Runtime. Only Nest's optional, uninstalled packages (`@nestjs/microservices`, `@nestjs/websockets`) are unresolved. The lockfile includes `@node-rs/argon2-linux-x64-gnu`. |

What those checks cover: the HTTP pipeline behind the entry point is unchanged (security headers, error envelope, `Secure; HttpOnly; SameSite=Strict` session cookie, non-HttpOnly CSRF cookie, 403 without or with a wrong CSRF header, generic 401 for a bad password, session across requests, logout); one initialisation under concurrent cold-start requests; `503` then recovery after a failed start; production refuses to start without `COOKIE_SECURE`; SPA client routes return `index.html`; `/api/*` never does.

**`@vercel/nft` tracing is not `vercel build`.** The trace above shows which files the shim reaches. It does not run Vercel's builder, does not apply `vercel.json` routing or function configuration, does not create the `.vercel/output` layout, does not select the Node.js runtime and does not check bundle size limits. A clean trace is therefore weaker evidence than a successful `vercel build`, and a successful `vercel build` is still weaker than a working preview deployment.

**Windows `EPERM` limitation.** `vercel build` could not be completed on the development machine (Windows 11) and has not been run here at all. The earlier record attributes this to the Windows account being unable to create symbolic links (that the builder needs them is the earlier finding, not re-confirmed here). This session re-checked only that precondition: from Node 24.23.0, `fs.symlinkSync` for a file and for a directory both fail with `EPERM: operation not permitted`, while a junction succeeds. No Vercel login or linked project exists on this machine either, so `vercel pull` and `vercel build` were not attempted again and the exact builder error was not re-captured. To validate locally, enable Windows Developer Mode (or run an elevated shell with the "Create symbolic links" right), or run `vercel build` on Linux/WSL or in CI. Both are owner actions, and none has been taken.

**Not verified on Vercel** (needs a first preview deployment, or at minimum a successful `vercel build` followed by `vercel deploy --prebuilt` of a preview; no Vercel login exists on this machine):

1. That every nested `/api/*` path reaches `api/index.js` through the rewrite, and that Vercel keeps the original query string (§2.1). The handler restores the URL whichever form Vercel delivers; the query string is the one assumption.
2. That Vercel's request and response helpers do not interfere with Express's `res.json`/`res.status`.
3. The function bundle on Linux, and the Node.js 24 runtime selection.
4. `waitUntil` and `attachDatabasePool` behaviour, cold-start time and memory.
5. `TRUST_PROXY=1` matching Vercel's actual hop count.
6. Connectivity to a real PostgreSQL and Temporal from Vercel's network.

### First preview checklist (owner action; credentials are never entered by the assistant)

1. `npx vercel login`, then `npx vercel link` at the repository root; confirm the settings in §3.
2. Add the variables in §4.1 to the **Preview** scope with a throwaway database; run migrations against it (§8).
3. Deploy a preview. Check, in this order: `/` and `/workflows/anything` return the SPA; `GET /api/v1/health` returns `{"status":"ok"}` as JSON; `GET /api/v1/ready` returns JSON (503 `not_ready` without Temporal); `GET /api/v1/auth/csrf` returns a token and sets the CSRF cookie; `GET /api/v1/nope` and `GET /api/test/nested` return the API's JSON 404, not Vercel's 404 page and not the SPA; with a session, `GET /api/v1/projects?pageSize=1` returns `"pageSize":1` and `?pageSize=500` returns 400 `VALIDATION_FAILED` (proves the query string arrives); the function logs show `__forgeops_api_path` nowhere in request URLs; sign in and out in the browser (cookies `Secure; HttpOnly; SameSite=Strict`); a POST without the CSRF header is refused; the function logs show no secrets.
4. Expect `GET /api/v1/ready` to be 503 until Temporal is reachable. That is correct.
5. Record each result as PASS / FAIL / BLOCKED with evidence ([`PRODUCTION_DEPLOYMENT.md`](PRODUCTION_DEPLOYMENT.md) §5).
