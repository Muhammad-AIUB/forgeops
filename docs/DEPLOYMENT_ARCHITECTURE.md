# ForgeOps — Production Deployment Architecture (feasibility result)

- **Status:** Proposal for owner review. **Not a decision.** No hosting design is accepted until the owner approves an ADR (CLAUDE.md, "Deployment architecture is under review").
- **Date:** 2026-12-04. Provider facts were re-checked on this date against the official pages listed in §9.
- **Constraints applied:** absolute infrastructure budget $0; no VPS; Vercel-first; no paid plan, no billing-required trial, no trial used as permanent hosting; Temporal stays; Worker Runtime stays separate and credential-free (ADR-021); Temporal UI never public (ADR-017).
- **Supersedes nothing.** The root [`DEPLOYMENT_ARCHITECTURE.md`](../DEPLOYMENT_ARCHITECTURE.md) (single-server Docker Compose draft) and ADR-013/015/016/017 stay as recorded until an ADR replaces them. Background analysis: [`VERCEL_FIRST_ARCHITECTURE_EVALUATION.md`](VERCEL_FIRST_ARCHITECTURE_EVALUATION.md), [`VERCEL_FIRST_SPIKE_PLAN.md`](VERCEL_FIRST_SPIKE_PLAN.md).

## 1. Result in one paragraph

**A complete, secure, always-on production deployment of ForgeOps is not possible under the current constraints.** The web SPA and, with more work, the HTTP API fit Vercel. Three required components do not: a **Temporal service**, the **Control Plane Worker** (a long-running Temporal poller) and the **Worker Runtime** (a long-running, privately reachable HTTP service). Every host that can run them at $0 either needs a payment card, sleeps, has no persistent storage, refuses inbound traffic, or exhausts its free quota within the month (§4). Temporal Cloud has no permanent free tier and its trial requires a card. Replacing Temporal with cron or a queue, or merging the Worker Runtime into another process, is forbidden by the constraints. The closest safe step is a **preview-only web deployment** plus completed configuration and runbooks, so that hosting can be switched on as soon as the owner relaxes one constraint (§7).

## 2. Actual runtime requirements (verified from the code)

| Component | Code | Runtime requirement | Network | Public? | Holds secrets |
|---|---|---|---|---|---|
| Web SPA | `apps/web` (React 19, Vite 8) | Static files; client routing needs an `index.html` fallback. Calls the API with **relative** `/api/v1/...` URLs. | Browser → same origin | Public | None (no `VITE_*` variables used) |
| HTTP API | `apps/api/src/main.ts` (NestJS 11, Express) | Node.js process, `pg` TCP pool (`DATABASE_POOL_MAX`, default 10), lazy Temporal **client** (gRPC). Sessions are `SameSite=Strict` cookies + CSRF double submit, so the API **must be same-origin with the SPA** (or proxied by it). Post-commit approval signals are fire-and-forget; the outbox sweep on the Control Plane Worker is the durable fallback. | In: HTTPS from browser. Out: PostgreSQL, Temporal | Public (behind the SPA origin) | `DATABASE_URL`, `TEMPORAL_API_KEY` |
| PostgreSQL | Drizzle migrations `apps/api/drizzle/` | Persistent, always reachable while workflows run; DB triggers enforce immutable versions and append-only audit. | Private | Private | — |
| Temporal | external service | Durable history, timers, task queues. gRPC (HTTP/2) on 7233. | Private | Private | — |
| Control Plane Worker | `apps/api/src/control-plane-worker.ts` | **Long-running** Node.js process: Temporal `Worker` on `CONTROL_PLANE_TASK_QUEUE` (persistent gRPC long-polls), plus a 15 s in-process tick (approval signal redelivery, reconciliation scan, approval cleanup). Graceful shutdown with 30 s grace. Cannot be a request-scoped function. | Out: PostgreSQL, Temporal, Worker Runtime (HTTP) | Private, no inbound | `DATABASE_URL`, `TEMPORAL_API_KEY`, dispatch **private** signing key |
| Worker Runtime | `apps/worker-runtime` | **Long-running** Node.js HTTP server; receives signed one-time jobs from the Control Plane Worker; allowlisted, credential-free activities only. Binds to `127.0.0.1` by design: ADR-021 §4.1 allows plain HTTP on localhost only, so a networked deployment needs TLS and a private network first. | In: from Control Plane Worker only | Private | Its own result-signing key and the Control Plane **public** key only (no DB/Temporal/API credentials; refuses to start otherwise, and in production without the Node.js permission model — `docs/security/ADR-021-SECURITY-ASSESSMENT.md`). Needs a dedicated OS user or container and egress filtering; exactly one instance. |
| Temporal UI | — | Administrative UI | — | **Never public** (ADR-017) | — |

Facts that matter for hosting:
- Nothing in the code uses WebSockets; gRPC is used only toward Temporal.
- No persistent local disk is needed by the API or workers; the in-memory reconciliation confirmation state only delays work after a restart (ADR-023).
- The Control Plane Worker and Worker Runtime must run **continuously** while any execution is active: approvals can wait up to `APPROVAL_TIMEOUT_SECONDS` (default 24 h).

## 3. Deployment architecture matrix

| Component | Runtime requirement | Public/private | Deployment target | Cost | Status |
|---|---|---|---|---|---|
| Web | Static + SPA fallback | Public | Vercel (Hobby) — config in `apps/web/vercel.json` | $0 | **Deployable**, but blocked today by the missing Vercel login on this machine (§6). The Node.js 20 blocker is resolved: the repository moved to Node.js 24 on 2026-12-04. Useless without an API. |
| API | Node.js + TCP PostgreSQL + Temporal gRPC client, same-origin with SPA | Public | Vercel Function: entry point `api/index.js` (every `/api/*` path reaches it through a `vercel.json` rewrite) → `apps/api/src/vercel.ts` (2026-12-07), same project and origin as the SPA; see [`VERCEL_DEPLOYMENT.md`](VERCEL_DEPLOYMENT.md) | $0 on Hobby (non-commercial use only) | **Entry point written and verified locally only (not run on Vercel).** Still **blocked** for a working deployment: needs a reachable PostgreSQL and Temporal. |
| PostgreSQL | Persistent DB | Private | Neon Free is the best $0 candidate (no card) | $0 | **Conditionally possible**: Neon Free gives 100 CU-h/month; an always-awake worker tick keeps compute on (~0.25 CU × 730 h ≈ 182 CU-h, **estimate**), so compute would be suspended mid-month. Not provisioned. |
| Temporal | Durable orchestration | Private | Temporal Cloud (card + paid usage) or self-hosted (needs an always-on host with persistent disk) | **> $0** | **BLOCKED** |
| Control Plane Worker | Always-on process, outbound gRPC | Private | Vercel Daemons (beta; Hobby quota lasts ~9–17 days/month; receives the deployment's env vars) or a paid/card-requiring container host | **> $0** for a whole month | **BLOCKED** |
| Worker Runtime | Always-on private HTTP service, isolated secrets | Private | No $0 host offers a private inbound service; Vercel Daemons accept **no inbound traffic** | **> $0** | **BLOCKED** |
| Temporal UI | Admin UI | Private | Local only (dev) / Temporal Cloud UI behind sign-in (would supersede ADR-017) | — | Not deployed (correct) |

## 4. Provider findings (checked 2026-12-04)

| Provider | Relevant facts | Usable at $0 without a card for an always-on worker? |
|---|---|---|
| Vercel Functions (Hobby) | Max duration 300 s. A Temporal worker cannot live in a function. Hobby is "personal or non-commercial use" only. | No (for workers). Yes for static SPA. |
| Vercel Daemons | Public Beta on all plans. Hobby: 5 Active CPU-h + 420 GB-h memory per month; a 2 GiB instance uses that in about 9 days, then daemons stop until the next month. No inbound HTTP/TCP; production deployments only; receive the deployment's env vars. | No (quota runs out; Worker Runtime needs inbound). |
| Vercel Node.js versions | Node.js 20 was deprecated for Builds and Functions on 2026-10-01; available versions are 22.x, 24.x, 26.x. A Vercel security bulletin (Brotli decoder RCE, CVE-2026-111497) tells Node 20 projects to move to 22/24. | — |
| Temporal Cloud | No permanent free tier. Trial: $150 credit, 90 days, **card required**. Pay-as-you-go bills all usage. | No |
| Temporal self-hosted | `temporal server start-dev` is "not intended for production use"; any self-hosted server needs an always-on host with persistent storage. | No $0 card-free host exists |
| Render Free | Free only for static sites, web services, Postgres, Key Value; **no background workers or private services**; web services sleep after 15 min; free Postgres expires after 30 days. | No |
| Koyeb | One free web service (512 MB), scales to zero after 1 h idle, "can't be used as a Worker Service", card required. | No |
| Fly.io | Card required for the free allowance. | No |
| Railway Free | $5 usage/month, 0.5 GB per service, services sleep without outbound traffic; covering 2–3 always-on services is **not verified** (estimate: no). | Not verified |
| Google Cloud Run / Azure Container Apps | Billing account required (GCP); Azure payment method not verified. | No / not verified |
| Northflank, Cloudflare Containers, Hugging Face Docker Spaces | Payment method / paid plan required; HF also blocks outbound gRPC on 7233. | No |
| Neon Free | No card; 100 CU-h/project/month; 0.5–1 GB storage; scale-to-zero after 5 min (cannot disable); 6 h restore window; compute suspended when CU-h are used up (data kept). | Database only, with the limit above |
| Supabase Free | Projects pause after 7 days of inactivity; 500 MB. | Database only |

## 5. Target architecture once hosting is available (proposal)

This keeps every accepted boundary and is the design the docs, code changes and runbook in this release prepare for.

```
Browser ──HTTPS──▶ Vercel project "forgeops-web"
                     ├─ static SPA (apps/web/dist)
                     └─ rewrite /api/:path* ──▶ API origin (same-origin proxy: cookies stay first-party,
                                                 SameSite=Strict + CSRF unchanged)
API (Vercel Function or container) ──TLS──▶ PostgreSQL (Neon, pooled URL, sslmode=require)
                                   ──TLS + API key──▶ Temporal (namespace-scoped)
Control Plane Worker (always-on, no inbound) ──TLS──▶ PostgreSQL, Temporal
        │  signed one-time job (Ed25519), private network + TLS only
        ▼
Worker Runtime (always-on, separate project/secret scope, no DB/Temporal/API credentials)
Temporal UI: provider console behind SSO, or local only — never exposed by ForgeOps.
```

> **Update 2026-12-07:** the committed Vercel configuration serves the API as a function of the **same** Vercel project (Root Directory = repository root), so no cross-project proxy rewrite is needed; the boundaries below are unchanged. Details and the list of what is not verified on Vercel: [`VERCEL_DEPLOYMENT.md`](VERCEL_DEPLOYMENT.md).

Secret boundaries (unchanged from ADR-021):
- API: `DATABASE_URL`, `TEMPORAL_API_KEY`. No signing key.
- Control Plane Worker: `DATABASE_URL`, `TEMPORAL_API_KEY`, dispatch private key, Worker Runtime public key.
- Worker Runtime: Control Plane public key, its own result private key. **Nothing else**, which rules out running it in the same Vercel project as the API/worker (Daemons inherit the deployment's env vars).
- Browser: nothing. No `VITE_*` variables exist.

Data flow: the browser calls the API; the API writes PostgreSQL and starts/signals Temporal after commit; Temporal schedules interpreter tasks on the Control Plane Worker; the worker records state through the Execution module, dispatches signed jobs to the Worker Runtime and validates signed results; approval decisions use the transactional outbox, redelivered every 15 s by the worker.

Failure and recovery: API restarts are stateless; worker restarts resume from Temporal history (durable); a lost workflow is reconciled to FAILED (ADR-023, now with the breaker on both paths); undelivered approval signals are retried with backoff and shown to operators after `APPROVAL_SIGNAL_STUCK_AFTER_SECONDS` / `APPROVAL_SIGNAL_ATTENTION_ATTEMPTS`; database recovery uses the provider's restore window (Neon Free: 6 h — too short for production, see runbook).

## 6. What can be deployed today, and what cannot

**Can be prepared and verified today (done in this release):**
- Release gate for PR #2 (CI green on every job).
- ADR-023 operator/scan consistency fix with tests (the namespace-wide breaker now applies on both paths). ADR-023 remains **Proposed** pending explicit owner approval.
- Temporal TLS + API key support (`TEMPORAL_TLS`, `TEMPORAL_API_KEY`) and a configurable API bind address (`HOST`), required by any networked Temporal and any container platform.
- `apps/web/vercel.json` (monorepo build, SPA fallback that never swallows `/api/*`, security headers, immutable asset caching).
- Env var classification, deployment steps and runbook.

**Cannot be deployed today, with the exact blocker:**
1. **Temporal service** — no $0, card-free, always-on option (§4).
2. **Control Plane Worker** — needs an always-on process for the whole month; the only card-free candidate (Vercel Daemons Hobby) stops after ~9–17 days.
3. **Worker Runtime** — needs a private inbound endpoint with TLS and its own secret scope; no $0 host offers it; ADR-021 §4.1 forbids plain HTTP off localhost, and its key management/TTL/replay questions (ADR-021 §7) are still open.
4. ~~**Vercel build itself**~~ — **resolved 2026-12-04.** The repository now pins Node.js 24 (`.nvmrc` 24.23.0, `engines.node` `24.x`). Node.js 24 was chosen over 22 because 22 reaches end of life on 2027-04-30 while 24 is supported until 2028-04-30 (Node.js release schedule), and Vercel builds 22.x, 24.x and 26.x. Verified locally on Node 24.23.0 (lint, typecheck, unit tests, integration tests, production build); CI result is recorded in `IMPLEMENTATION_PROGRESS.md`.
5. **Vercel access** — the Vercel CLI on this machine is not logged in; the owner must log in (credentials are never entered by the assistant).
6. **API on Vercel** — the function entry point now exists (2026-12-07) and is verified locally, including `waitUntil` for the post-commit signal attempt, but it has **not been run on Vercel**, and spike E1/E9 (NestJS on Vercel, Neon from a Function) has not been run. It is a Temporal client only; the Control Plane Worker is not and cannot be started in it. See [`VERCEL_DEPLOYMENT.md`](VERCEL_DEPLOYMENT.md) §1 and §7.

Deploying only the SPA would produce a public login page that cannot reach any API. That is not a working deployment, so it is recommended **only as a preview** to verify the build configuration.

## 7. Alternatives outside the current constraints (not selected, not approved)

**No production hosting design is selected, and production hosting is unresolved.** The owner's constraints stay in force: **absolute infrastructure budget of $0, no VPS, Vercel-first**. Under them (§1, §4, §6) a complete, secure, always-on deployment is not possible today.

The table records what each alternative would change, so that the owner can see the consequence of relaxing a constraint if the owner ever chooses to. **Each of A and B breaks a current constraint, so neither is available under the constraints as written. None is recommended, selected or approved, and choosing any of them would need the owner's explicit decision and an approved ADR.**

| Alternative | What would change | Constraint it conflicts with | Approx. cost |
|---|---|---|---|
| A. A small monthly budget | Temporal Cloud (pay-as-you-go) + one always-on container host for the two workers (separate services) + Neon paid compute | $0 budget | Usage-based; Temporal Cloud has no published free tier; worker hosts from ~$4–7/month each (2026-11-30 evaluation) |
| B. One small VPS (or the owner's own always-on machine) | Run Temporal (with PostgreSQL persistence) and both workers in separate containers/users on one host; keep web on Vercel | No VPS; $0 only on hardware the owner already runs 24/7 | VPS price |
| C. A non-production demo | Run Temporal + workers on the owner's machine while demonstrating, exposed only through the Vercel-hosted SPA via a tunnel to the API | None, but it is **not production** (downtime whenever the machine is off) and does not solve hosting | $0 |

Neutral note, not a recommendation: ADR-013/015/016/017 still describe a single-server shape, and the owner's direction on deployment is under review (see the status above).

## 8. Estimated operational cost

Under the constraints as written: **$0, because nothing beyond a preview can run.** Neon Free and Vercel Hobby are $0, but Vercel Hobby forbids commercial use.

## 9. Sources (checked 2026-12-04)

- Vercel: https://vercel.com/docs/functions/limitations · https://vercel.com/docs/daemons · https://vercel.com/docs/daemons/limits · https://vercel.com/docs/plans/hobby · https://vercel.com/legal/terms · https://vercel.com/changelog/node-js-20-is-being-deprecated · https://vercel.com/docs/functions/runtimes/node-js/node-js-versions · https://vercel.com/kb/bulletin/node-js-security-advisory
- Temporal: https://temporal.io/pricing · https://docs.temporal.io/cli/server · https://docs.temporal.io/self-hosted-guide/production-checklist
- Hosts: https://render.com/docs/free · https://www.koyeb.com/docs/reference/instances · https://www.koyeb.com/docs/faqs/pricing · https://docs.fly.io/about/pricing · https://docs.railway.com/pricing/free-plan · https://docs.cloud.google.com/free/docs/free-cloud-features · https://azure.microsoft.com/en-us/pricing/details/container-apps/ · https://northflank.com/pricing · https://developers.cloudflare.com/containers/pricing/ · https://huggingface.co/docs/hub/spaces-overview
- Databases: https://neon.com/pricing · https://neon.com/docs/introduction/plans · https://supabase.com/pricing
