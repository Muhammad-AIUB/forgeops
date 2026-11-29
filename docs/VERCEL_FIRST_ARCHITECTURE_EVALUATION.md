# ForgeOps — Vercel-first Architecture Evaluation

- **Status:** Evaluation only. Nothing here is an accepted decision. No ADR has been created or changed.
- **Date:** 2026-11-30 (all external sources checked on this date)
- **Deployment direction under evaluation (from the project owner):** frontend on Vercel, API on Vercel, other managed services allowed, **no VPS and no self-managed servers**.

Labels used in this document:

- **[Verified]** — stated in the official documentation linked next to it.
- **[Not verified]** — not found in official documentation, or the page did not show it.
- **[Assumption]** / **[Estimate]** — reasoning by this evaluation, not a documented fact.

---

## 1. Executive summary

1. The accepted architecture assumes one self-managed server running Docker Compose, Caddy, a self-hosted Temporal server and one PostgreSQL container. Under a Vercel-first, no-VPS direction, **ADR-013, ADR-015, ADR-016 and ADR-017 conflict directly**, and **ADR-001 cannot be implemented as written**: it requires the API process to also be a long-running Temporal worker, and Vercel Functions have a maximum duration ([Verified], §2).
2. The React + Vite SPA and the NestJS API both fit Vercel. Vercel supports Vite SPAs with a rewrite rule and NestJS with zero configuration, deployed as a single Vercel Function ([Verified]).
3. **Neither orchestration option runs entirely inside normal Vercel Functions while keeping the current design**:
   - **Option A (Temporal Cloud):** Temporal Cloud does not run user code. Workers are long-running pollers that must be hosted somewhere ([Verified]). Vercel's new **Daemons** product (Public Beta) is designed for this kind of worker, and established managed hosts (Render, Railway, Fly.io, Cloud Run worker pools, AWS Fargate) are alternatives.
   - **Option B (Vercel Workflow SDK):** no workers to host; runs are pinned to the deployment that created them ([Verified]). However, it replaces Temporal and so changes ADR-001, ADR-004, ADR-007, ADR-017 and ADR-018. It also removes the separate Worker Runtime process boundary unless extra isolation is designed.
4. **Recommendation (for owner review, not a decision):** **Option A** — Vercel (SPA + NestJS API as a Temporal *client*) + Temporal Cloud + managed PostgreSQL (Neon as the first candidate) + a managed always-on host for the two worker processes. It keeps the largest share of accepted ADRs and the Worker security boundary. Before any ADR is written, run a short **validation spike** (§11) to confirm:
   - a Temporal worker runs reliably on the chosen host;
   - NestJS runs on Vercel as expected.
5. **Product positioning is an open owner decision:** whether ForgeOps remains "self-hosted" is not settled by this evaluation (§10).

---

## 2. Current architecture conflicts

Sources: `docs/adr/` (ADR-001 to ADR-020), `README.md`, `DEPLOYMENT_ARCHITECTURE.md` (repository root; there is no `docs/DEPLOYMENT_ARCHITECTURE.md` yet — see ADR-020), `docs/CONTAINER_ARCHITECTURE.md`, `docs/WORKER_SECURITY_MODEL.md`, `docs/DATA_ARCHITECTURE.md`, `docs/MODULE_DEPENDENCIES.md`, `CLAUDE.md`.

| Item | Current decision / statement | Conflict with Vercel-first, no VPS | Severity |
|---|---|---|---|
| ADR-001 | The API process hosts the Control Plane Task Queue activity, "so it also acts as a Temporal worker for that queue". | A Temporal worker is a long-running poller. Vercel Functions stop at their max duration (300 s default; 800 s max GA on Pro/Enterprise; 1800 s beta) [Verified]. The intent (results return through Temporal to Execution's public interface) can stay, but the hosting must move. | **High** |
| ADR-002 | Worker Runtime is a separate process. | Option A keeps this. Option B would run steps as functions in the API deployment unless extra isolation is designed. | Medium (Option B) |
| ADR-004 | A generic **Temporal** interpreter consumes a JSON snapshot. | Option A: unchanged. Option B: requires a different engine; feasibility of a JSON-driven interpreter on Vercel Workflow is [Not verified]. | High (Option B) |
| ADR-007 | "Execution signals Temporal." | Option A: unchanged (signals from a Vercel Function are supported [Verified]). Option B: needs rewording to hooks/resume. | Medium (Option B) |
| ADR-010 | Same-origin cookie sessions with CSRF, HTTPS through Caddy. | Mechanism still works; HTTPS moves to Vercel. Same-origin depends on how SPA and API are routed on Vercel ([Not verified], §7). | Low–Medium |
| ADR-012 | NestJS 11 + Express adapter. | Vercel supports NestJS zero-config [Verified]; Express adapter specifics [Not verified]. Each request is bound by Function limits (4.5 MB body, max duration) [Verified]. | Low |
| ADR-013 | SPA static assets **served by Caddy**. | Vercel serves the SPA. React + Vite part is unaffected. | **High** (Caddy part) |
| ADR-014 | Drizzle ORM. | Compatible with Neon, Supabase, node-postgres and postgres-js drivers [Verified]. | None |
| ADR-015 | ForgeOps and Temporal share **one PostgreSQL container** with separate logical databases and users. | No containers to run. With Temporal Cloud, Temporal's persistence is managed by Temporal and no Temporal database is needed [Verified]. | **High** |
| ADR-016 | **Caddy** reverse proxy with automatic HTTPS. | Vercel provides HTTPS and certificates automatically [Verified]. Caddy has no role. | **High** |
| ADR-017 | Temporal UI private: localhost/private network/**SSH tunnel**, not via Caddy. | Temporal Cloud's Web UI is SaaS behind sign-in and is **not** covered by its network connectivity rules [Verified]. No SSH tunnel model. | **High** |
| ADR-018 | Vitest, Temporal testing utilities, Testcontainers, Playwright. | Option A: unchanged. Option B: Temporal testing utilities no longer apply; the Workflow SDK testing approach is [Not verified]. | Medium (Option B) |
| ADR-019 | MVP observability: Pino, health checks, **Temporal UI**. | Pino logs go to Vercel/host logs; Temporal UI becomes Temporal Cloud UI (Option A) or Vercel's Workflows tab (Option B). | Low |
| ADR-011 | Workflow secrets deferred. Open point: how deployment credentials are supplied. | Not a conflict. Vercel environment variables (Secret type) are a likely answer to the open point, but this is a decision, not a fact. | Info |
| `DEPLOYMENT_ARCHITECTURE.md`, `docs/CONTAINER_ARCHITECTURE.md`, `README.md`, `CLAUDE.md` | Single VPS, Docker Compose, Caddy, Temporal DB container. | Contradict the new direction once a decision is made. | High (docs) |
| Product positioning | "Self-hosted" in README, PRODUCT_VISION, MODULE_BOUNDARIES. | Running on Vercel and managed services is not self-hosting in the usual sense. **Owner decision** (§10). | Product |

---

## 3. Option A — Vercel + Temporal Cloud + managed PostgreSQL + managed worker hosting

### 3.1 Architecture overview

```
Browser ──HTTPS──> Vercel (SPA static files + NestJS API Function)
                       │  Temporal client (start / signal / query)
                       ▼
                 Temporal Cloud (managed; API key or mTLS)
                       ▲                        ▲
     polls task queue  │                        │ polls Control Plane Task Queue
          ┌────────────┴───────┐      ┌────────┴──────────────────┐
          │ Worker Runtime     │      │ Control Plane Worker       │
          │ (allowlisted,      │      │ (API codebase; runs the    │
          │  credential-free   │      │  ADR-001 API-side activity │
          │  activities; no DB)│      │  → Execution public iface) │
          └────────────────────┘      └─────────────┬──────────────┘
          managed always-on host       managed always-on host
                                                    ▼
NestJS API Function ─────────────────────────> Managed PostgreSQL (ForgeOps DB only)
```

### 3.2 Component responsibilities

| Component | Runs on | Responsibility |
|---|---|---|
| SPA | Vercel static hosting | Operator dashboard. A rewrite to `index.html` handles deep links [Verified]. |
| NestJS API | Vercel Function (single function, Fluid compute) [Verified] | Identity, Workflow, Execution, Approvals, Audit modules. Acts as a Temporal **client** only: starts workflows, sends signals/updates, then returns [Verified that the TS client supports this]. |
| Temporal Cloud | Temporal SaaS | Durable state, timers, retries, history. Temporal manages persistence [Verified]. |
| Worker Runtime | Managed always-on host (§5) | Generic interpreter workflow + allowlisted activities. Holds only Temporal credentials, **no ForgeOps DB credentials** (ADR-001). |
| Control Plane Worker | Managed always-on host (§5) | Hosts the ADR-001 API-side activity on the Control Plane Task Queue. It is the same NestJS codebase started in "worker mode", so the activity can call Execution's public interface in-process. Holds DB credentials. [Assumption: this split is the minimal change to ADR-001; it needs an ADR.] |
| Managed PostgreSQL | e.g. Neon (§6) | ForgeOps data only; no Temporal database needed. |

### 3.3 Request and execution flow

1. An Operator starts an execution: `POST /api/v1/workflows/:id/executions` with `workflowVersionId` → API Function validates, writes the execution record (QUEUED), starts the Temporal workflow with the secret-free snapshot (ADR-004, ADR-005), returns 202.
2. Worker Runtime picks up workflow and activity tasks, runs allowlisted activities.
3. Each activity result is sent to the Control Plane Task Queue; the Control Plane Worker's API-side activity calls Execution's public interface, which writes the result idempotently (ADR-001).
4. A sensitive step puts the workflow into waiting (`condition()` on a signal/update) [Verified mechanism]; Execution sets `WAITING_FOR_APPROVAL`.
5. An Owner approves via the API → Approvals records the decision → calls Execution → Execution signals Temporal from the API Function (ADR-007).
6. Workflow continues or ends; terminal state is written through the same ADR-001 path.

### 3.4 Evaluation against required criteria

| Criterion | Assessment |
|---|---|
| Durable execution | Temporal core capability; persistence managed by Temporal Cloud [Verified]. |
| Retry / failure recovery | Activity retry policies and timeouts as in `FAILURE_HANDLING.md`; unchanged. |
| Human approval and waiting | Signals/updates + `condition()`; execution timeout defaults to infinite; timers up to 100 years; 10,000 signals per execution [Verified]. |
| Version pinning | Snapshot input pins the definition (ADR-004/005). Worker Versioning "Pinned" keeps running workflows on the worker code version they started with [Verified]; minimum TS SDK v1.12 [Verified]; GA status [Not verified]. |
| Sequential execution | Interpreter loops over the step array (ADR-006); unchanged. |
| Worker model | Long-running pollers that **you host** [Verified]. Serverless Workers exist only for AWS Lambda and GCP Cloud Run, in **Public Preview**; Vercel is not a supported provider [Verified]. |
| Observability | Temporal Cloud Web UI; OpenMetrics endpoint for metrics; control-plane audit logs [Verified]. Pino logs from Vercel and the worker host. |
| Vendor lock-in | Temporal is open source; workflows could move to self-hosted Temporal later. Vercel lock-in is limited to hosting. [Assumption] |
| Operational complexity | Three vendors (Vercel, Temporal Cloud, DB) plus a worker host (could be Vercel Daemons). No servers to patch. |
| Pricing model | See §8. |
| Limits | 2 MB payload per request, 4 MB gRPC message, 51,200 events or 50 MB history per workflow [Verified]. ADR-004's size limits must fit inside these. |

### 3.5 Advantages
- Keeps ADR-001 (intent), ADR-002, ADR-004, ADR-005, ADR-006, ADR-007, ADR-008, ADR-009, ADR-014, ADR-018 essentially unchanged.
- Keeps the Worker security boundary: the Worker Runtime holds no ForgeOps DB credentials.
- Temporal testing utilities (time skipping, replay tests) remain usable [Verified].
- Removes the need to operate the Temporal server and its database.

### 3.6 Disadvantages
- Worker hosting is still required; Vercel Daemons are **Public Beta**, production-only (no preview deployments), no autoscaling [Verified].
- Temporal Cloud Web UI is publicly reachable behind sign-in; ADR-017's "private via SSH tunnel" model cannot be kept [Verified].
- Another vendor bill and account (Temporal Cloud).
- Worker ↔ Temporal Cloud traffic goes over the public internet with mTLS/API key, unless private connectivity is used (AWS PrivateLink / GCP PSC / Azure Private Link, which requires a cloud account) [Verified].

### 3.7 Security concerns
- Temporal API keys must be stored as secret environment variables on Vercel and the worker host; keys have a maximum 2-year expiry [Verified]. Whether a key can be limited to specific task queues: [Not verified]; permissions are namespace-level [Verified].
- Two worker processes with different trust levels must not share a deployment that injects DB credentials into both (see §5, Vercel Daemons note).

### 3.8 Migration impact
No application code exists yet, so the impact is documentation and ADRs: supersede ADR-013 (Caddy part), ADR-015, ADR-016, ADR-017; amend ADR-001 (where the Control Plane activity runs); update deployment docs, README, CLAUDE.md.

---

## 4. Option B — Vercel + Vercel Workflow SDK + managed PostgreSQL

### 4.1 Architecture overview

```
Browser ──HTTPS──> Vercel project
                     ├─ SPA static files
                     ├─ NestJS API Function
                     └─ Workflow functions ('use workflow' orchestrator + 'use step' steps,
                        dispatched through Vercel Queues)
                               │
                               ▼
                      Managed PostgreSQL (ForgeOps DB)
```

### 4.2 Component responsibilities

| Component | Responsibility |
|---|---|
| SPA | Same as Option A. |
| NestJS API | Business modules; starts workflow runs and resumes hooks for approvals. |
| Workflow orchestrator (`'use workflow'`) | Deterministic code that replays from an event log [Verified]. Would host the generic interpreter. |
| Steps (`'use step'`) | Run as isolated routes with full Node.js access; dispatched through Vercel Queues [Verified]. Would implement allowlisted activities. |
| Optional untrusted execution | Vercel Sandbox (Firecracker microVM) for future build/test workloads [Verified]; not needed in the MVP. |

### 4.3 Request and execution flow
1. API starts a run with the snapshot as input.
2. The orchestrator iterates the step array and calls step functions.
3. For approval, the orchestrator waits on a hook; the API resumes it after Approvals records the Owner's decision. **A hook token routes the payload but does not authenticate the sender** [Verified], so authorization must stay in the API.
4. Steps write results through Execution's logic — in the same deployment, with access to the same environment variables [Assumption about env scoping; not verified as separable].

### 4.4 Evaluation against required criteria

| Criterion | Assessment |
|---|---|
| Durable execution | Event-log replay; `sleep()` uses no compute while suspended [Verified]. |
| Retry / failure recovery | 3 retries by default (4 attempts), `maxRetries`, `FatalError`, `RetryableError` [Verified]. Steps may run more than once — must be idempotent. |
| Human approval and waiting | Hooks/webhooks with no run duration limit [Verified]. |
| Version pinning | "Each run stays on the deployment that created it" [Verified]. Runs pinned to a **deleted** deployment never finish on their own; rollbacks do not stop old runs [Verified]. Deployment retention therefore becomes an operational concern. |
| Sequential execution | Possible in code. A **generic interpreter driven by JSON snapshots** is [Not verified]; Vercel's "dynamic workflows" are experimental and use JavaScript source strings, not JSON [Verified]. |
| Worker model | No separate worker process; steps are functions in the deployment. Step duration follows Function limits [Verified]. |
| Observability | Workflows tab under Observability, CLI and local web UI [Verified]. |
| Vendor lock-in | Open-source SDK with "Worlds" (Local, Vercel, Postgres) [Verified]; production status of the Postgres World [Not verified]. Higher dependency on Vercel than Option A. [Assumption] |
| Operational complexity | Lowest: one platform plus the database. |
| Pricing model | See §8. |
| Limits | 25,000 events and 10,000 steps per run; 50 MB max payload; 240 s replay limit [Verified]. |
| Maturity | Product-level GA status [Not verified]. NestJS support is **beta** [Verified]. |

### 4.5 Advantages
- No worker hosting; single vendor for compute.
- Deployment-level run pinning matches the "immutable versions" idea.
- No Temporal Cloud bill or account.

### 4.6 Disadvantages
- Replaces Temporal: ADR-001, ADR-004, ADR-007, ADR-017, ADR-018 need rewriting, and ADR-019's "Temporal UI".
- Worker Runtime stops being a separate process (ADR-002); steps share the API deployment's runtime and, by default, its environment variables — the "Worker holds no DB credentials" property of ADR-001 is lost unless a separate isolation design is added. [Assumption; needs verification]
- JSON-driven generic interpreter not proven on this engine.
- NestJS integration is beta; product-level GA not verified.
- Old runs depend on old deployments being kept.

### 4.7 Security concerns
- Hook tokens are not authentication; approval authorization must stay in the API and Approvals module.
- Shared runtime between API and steps weakens the documented Worker boundary (`WORKER_SECURITY_MODEL.md`).

### 4.8 Migration impact
Larger: most orchestration ADRs (001, 004, 007, 017, 018, part of 019) and `MODULE_DEPENDENCIES.md` / `MODULE_BOUNDARIES.md` (Temporal statements) must change in addition to the deployment ADRs.

### 4.9 Other options considered
- **Option A′ — Temporal Cloud + Temporal Serverless Workers (AWS Lambda / GCP Cloud Run).** Removes always-on worker hosting, but it is **Public Preview**, requires an AWS or GCP account, requires Worker Versioning, and Lambda activities are limited to 15 minutes per invocation [Verified]. Not recommended for the MVP now; worth revisiting when GA.
- No option was found that is materially better than A or B for this project.

---

## 5. Worker hosting comparison (Option A)

The hard requirement: an always-on Node.js process with an outbound connection to Temporal Cloud, no inbound port, restarted on crash, no VPS.

| Host | Always-on worker, no inbound port | Restart on crash | Deploy | Status / notes | Published pricing |
|---|---|---|---|---|---|
| **Vercel Daemons** | Yes; "workflow workers that retrieve tasks from a workflow engine" is a listed use case; no inbound HTTP/TCP [Verified]. Temporal specifically: [Not verified]. | Yes, exponential backoff 1 s → 5 min [Verified]. | Dockerfile/Containerfile, linux/amd64 [Verified]. | **Public Beta**; production deployments only; no autoscaling; 1/2/4/8 GiB sizes; Hobby quota (5 Active CPU-h, 420 GB-h memory per month) — a 2 GiB instance exhausts the memory quota in about 9 days [Verified quota; Estimate for days]. Static outbound IP: [Not verified]. | Pro billed by Active CPU and Provisioned Memory; unit prices [Not verified]. |
| **Render Background Worker** | Yes [Verified]. | Auto-restart [Not verified]. | Git, Dockerfile, or image [Verified]. | Private network can send, not receive [Verified]. | $7 (0.5 CPU/512 MB), $25 (1 CPU/2 GB) per month [Verified]. |
| **Railway** | [Not verified explicitly]. | Restart policy exists; options [Not verified]. | GitHub, Docker images [Verified]. | Private networking; static outbound IPs on Pro [Verified]. | Usage-based: RAM $10/GB-month, CPU $20/vCPU-month; plan minimums $5/$20 [Verified]. |
| **Fly.io Machines** | Yes (any process) [Assumption]. | `always` / `on-fail` policies [Verified]. | Docker image [Assumption]. | Static egress IP available [Verified]. | shared-cpu-1x 512 MB ≈ $3.69/month (iad) [Verified]. |
| **Cloud Run worker pools** | Yes; no endpoint; for continuous background work [Verified]. | [Not verified]. | Container image or source [Verified]. | Preview since 2025-06-25; GA [Not verified]. Requires a GCP project. | [Not verified]. |
| **AWS ECS on Fargate** | Yes [Assumption: standard ECS service]. | ECS scheduler [Assumption]. | Container image. | Requires VPC, IAM, task definitions [Assumption]. | ≈ $0.0405 per vCPU-hour, per-second billing (us-east-1 x86) [Verified]. |
| **Azure Container Apps** | Yes, ingress disabled with min replicas ≥ 1 [Verified]. | — | Container image [Verified]. | Requires an Azure environment. | Free monthly grant; unit rates [Not verified]. |
| **Plain Vercel Functions** | **No.** Functions end at max duration; Vercel points to Workflows for unlimited execution [Verified]. | — | — | Not suitable for a Temporal worker. | — |

**Important boundary note for Vercel Daemons:** Daemons receive **the deployment's environment variables** [Verified]. If the Worker Runtime daemon runs in the same Vercel project as the API, it would receive the database credentials, breaking ADR-001's "Worker holds no ForgeOps database credentials". Running the Worker Runtime in a **separate Vercel project** (or on another host) avoids this. [Assumption: per-project env separation is sufficient; to be confirmed.]

**Assessment:** Vercel Daemons give the simplest single-vendor setup but are beta and production-only. Render, Railway and Fly.io are mature, simple, and need no cloud networking. Cloud Run, Fargate and Azure add cloud-account and networking work for a solo developer.

---

## 6. Managed PostgreSQL comparison

| Provider | Serverless connections | Drizzle | Separate DBs / restricted roles | Backup / PITR | Scale to zero | Published pricing | Vercel Marketplace |
|---|---|---|---|---|---|---|---|
| **Neon** | PgBouncer transaction pooler (`-pooler` host); serverless driver over HTTP and WebSocket; use a direct connection for migrations [Verified]. | `neon-http`, `neon-serverless`, `node-postgres`, `postgres-js` [Verified]. | Up to 500 databases and 500 roles per branch; restricted roles via GRANT [Verified]. | History/PITR: Free 6 h, Launch up to 7 days, Scale up to 30 days [Verified]. | Free: after 5 min (cannot disable); Launch: can disable; Scale: configurable [Verified]. | Free $0 (100 CU-h, 0.5 GB/project); Launch $0.106/CU-h; Scale $0.222/CU-h; storage $0.35/GB-month [Verified]. | Yes [Verified]. |
| **Supabase** | Supavisor: session (5432) and transaction (6543) modes; for serverless `max: 1`, `prepare: false` [Verified]. | `postgres-js` with `prepare: false` [Verified]. | Custom roles with GRANT [Verified]; multiple databases per project [Not verified]. | Pro: daily, 7 days; PITR add-on $100/month per 7 days [Verified]. | Free projects pause after 1 week inactive [Verified]. | Free $0; Pro from $25/month [Verified]. | Yes [Verified]. |
| **AWS Aurora / RDS** | RDS Proxy must be in the same VPC and cannot be public [Verified] — hard to reach from Vercel without extra networking [Assumption]. | `node-postgres`, `postgres-js`, Data API driver [Verified]. | Standard Postgres. | Backup retention 0–35 days [Verified]. | Aurora Serverless v2 can pause (≈15 s resume); not with RDS Proxy attached [Verified]. | [Not verified]. | Aurora Postgres: yes [Verified]. |
| Vercel Postgres | — | — | — | — | — | — | **No longer available**; moved to Neon in Dec 2024 [Verified]. |

Notes:
- Vercel recommends `attachDatabasePool(pool)` with a module-scope pool on Fluid compute [Verified]; Neon's docs recommend creating its WebSocket `Pool` per request [Verified]. The pooling pattern is a design choice still to be made.
- With **Temporal Cloud**, no Temporal database is needed, so ADR-015's "separate logical databases and users for ForgeOps and Temporal" is no longer required. Separate **roles** (e.g. a migration role vs. a runtime role) remain possible on Neon and Supabase.
- With the **Workflow SDK Postgres World** (Option B, only if not using the Vercel World), a second database or schema would be needed; status [Not verified].

**Assessment:** Neon fits best on paper: native Drizzle drivers, Marketplace integration, many databases and roles, PITR by plan. Supabase is a solid alternative. Aurora/RDS is the least suitable from Vercel because of VPC-bound pooling.

---

## 7. Security and operational implications

| Topic | Option A | Option B |
|---|---|---|
| Temporal UI access | Temporal Cloud Web UI is SaaS at cloud.temporal.io, behind sign-in (email/password, Google, Microsoft, SAML on all plans), with account roles and namespace permissions; it is **not** restricted by Connectivity Rules [Verified]. ADR-017 must change. | No Temporal UI; Vercel dashboard Workflows tab, protected by Vercel team access [Verified tab exists; access model assumption]. |
| Secrets / env vars | Vercel env vars are encrypted at rest; "Secret" type is write-only after saving; per-environment scoping [Verified]. Worker host has its own secret store. Workflow secrets remain deferred (ADR-011). | Same Vercel env vars, but steps share the API deployment's env [Assumption]. |
| Worker-to-API communication | Unchanged from ADR-001: results travel through Temporal (Control Plane Task Queue), no direct HTTP call from worker to API. No new service-to-service auth needed. | In-deployment function calls; no network hop. |
| Service-to-service auth | API, Worker Runtime and Control Plane Worker authenticate to Temporal Cloud with API keys or mTLS [Verified]. Vercel OIDC tokens can replace long-lived keys for clouds that accept them [Verified]; Temporal Cloud accepting Vercel OIDC [Not verified]. | Internal to Vercel. |
| Network exposure | Temporal Cloud reachable publicly with mTLS/API key; Connectivity Rules and Stable IPs available [Verified]. Vercel Function egress IPs are dynamic unless Static IPs ($100/month per project, Pro/Enterprise) [Verified]. | No external orchestrator endpoint. |
| Sessions (ADR-010) | Opaque DB-backed sessions and CSRF still work. Keeping same-origin requires serving SPA and API from one domain (e.g. one project, or rewrites) — exact setup [Not verified]. | Same. |
| Preview deployments | API previews work; Daemons do not run in previews [Verified] → workflows cannot run end-to-end in previews if Daemons host the workers. | Previews work [Assumption]. |
| Audit and observability | Pino → Vercel logs and worker host logs; Temporal Cloud metrics (OpenMetrics) and control-plane audit logs (30 days, to Kinesis/Pub/Sub) [Verified]. ForgeOps business audit stays in the Audit module. | Pino → Vercel logs; Workflows observability tab. |
| Backup and recovery | ForgeOps DB: provider PITR (§6). Temporal: retention 1–90 days (default 30) and optional History Export [Verified]. | ForgeOps DB: provider PITR. Workflow run data: retention and backup [Not verified]. |
| Deployment protection | Vercel Authentication on all plans; Password Protection on Pro (paid add-on); Trusted IPs Enterprise only [Verified]. | Same. |

---

## 8. Cost factors

Only published prices are quoted. No total monthly estimate is given, because Vercel plan prices, Daemon unit prices and actual usage were not verified.

| Cost item | Option A | Option B | Source |
|---|---|---|---|
| Vercel Functions | Active CPU + provisioned memory | Same, plus workflow step functions | [Verified model] vercel.com/docs/functions/limitations |
| Vercel plan | Pro likely needed for Daemons beyond Hobby quota [Estimate] | Hobby may suffice early [Estimate] | — |
| Orchestration | Temporal Cloud: Actions $50/M (pay-as-you-go/Developer), Active storage $0.042/GBh, Retained $0.00105/GBh, support 10% of usage; Business plan min $500/month | Workflow: $0.02 per 1K events, $0.50/GB written, $0.50/GB-month retained; Hobby includes 50K events and 1 GB written; Functions and Queues billed separately | docs.temporal.io/cloud/pricing; vercel.com/docs/workflows/pricing |
| Worker hosting | Daemons (unit price [Not verified]) or e.g. Render $7–25/month per worker, Fly ≈ $3.69/month (512 MB), Railway usage-based | None | §5 sources |
| Database | Neon Free → Launch $0.106/CU-h; Supabase Free → Pro $25/month | Same | §6 sources |
| Optional networking | Vercel Static IPs $100/month/project; Render dedicated IPs $100/month | Same | vercel.com/docs/networking/static-ips; render.com/pricing |

Note: Temporal's public pricing page and docs use different names for the entry tier ("pay-as-you-go" vs. "Developer"); "Essentials" appears only in an FAQ and is [Not verified].

---

## 9. Existing ADRs affected

| ADR | Option A | Option B |
|---|---|---|
| 001 Worker result persistence | **Amend**: Control Plane activity moves from the API Function to a "Control Plane Worker" process | **Supersede** (no Temporal task queues) |
| 002 MVP modules / Worker Runtime | Unchanged | **Amend** (Worker Runtime no longer a separate process unless isolation is added) |
| 004 Temporal interpreter | Unchanged | **Supersede** |
| 005 Version pinning | Unchanged | Unchanged in intent; mechanism changes |
| 007 Approval flow | Unchanged | **Amend** ("signals Temporal" → hook resume) |
| 010 Sessions | Possibly amend (HTTPS via Vercel; same-origin routing) | Same |
| 011 Defer secrets | Unchanged; open point on deployment credentials may be answered | Same |
| 012 NestJS | Unchanged (confirm on Vercel) | Unchanged |
| 013 React + Vite SPA served by Caddy | **Supersede** (served by Vercel) | Same |
| 014 Drizzle | Unchanged | Unchanged |
| 015 PostgreSQL separation | **Supersede** (no Temporal DB; managed provider) | **Supersede** |
| 016 Caddy | **Supersede** | **Supersede** |
| 017 Private Temporal UI | **Supersede** (Temporal Cloud UI with SSO/roles) | **Supersede** (no Temporal UI) |
| 018 Testing stack | Unchanged | **Amend** (no Temporal testing utilities) |
| 019 Phased observability | Amend wording (Temporal Cloud UI) | Amend (Workflows tab) |
| 020 Merge container doc | Unchanged, but the merged document must describe the new deployment | Same |

Unaffected under both options: ADR-003, ADR-006, ADR-008, ADR-009.

---

## 10. Open questions (need owner decisions)

1. **Product positioning:** does ForgeOps remain "self-hosted"? Options include: a managed-cloud MVP with self-hosting as a later deployment target; or dropping the self-hosted positioning. This affects README, PRODUCT_VISION, MODULE_BOUNDARIES and CLAUDE.md.
2. **Orchestration engine:** Temporal Cloud (Option A) or Vercel Workflow SDK (Option B).
3. **Worker host (Option A):** Vercel Daemons (beta, production-only) or an established managed host (Render / Railway / Fly.io).
4. **ADR-001 adjustment:** accept a separate "Control Plane Worker" process (same codebase, worker mode) that holds DB credentials?
5. **Isolation of Worker Runtime credentials:** separate Vercel project or separate provider for the Worker Runtime?
6. **Database provider:** Neon or Supabase; pooling pattern (`attachDatabasePool` with TCP pool vs. Neon serverless driver).
7. **Same-origin routing** for SPA + API on Vercel (one project vs. two projects with rewrites), given ADR-010's cookie/CSRF design.
8. **Temporal UI access policy** to replace ADR-017 (SSO, roles, who gets access).
9. **Preview environments:** acceptable that full workflow runs work only in production if Daemons are used?
10. **Budget ceiling** for Vercel plan, Temporal Cloud and worker hosting.
11. Items to verify in a spike: Temporal TS worker on the chosen host (long-lived gRPC); NestJS + Express adapter on Vercel; Temporal Cloud acceptance of Vercel OIDC (optional); Option B JSON-driven interpreter feasibility (if B is still considered).

---

## 11. Recommendation (for review — not a decision)

**Recommended: Option A — Vercel + Temporal Cloud + Neon + managed always-on worker hosting**, with a validation spike before any ADR.

Reasoning:
1. **Least architectural churn.** Option A keeps the accepted orchestration design (ADR-001 intent, 002, 004, 005, 007, 018). Option B rewrites most orchestration ADRs.
2. **Keeps the Worker security boundary.** The Worker Runtime stays a separate process without database credentials, as required by ADR-001 and `WORKER_SECURITY_MODEL.md`. Option B would lose this by default.
3. **Proven fit for the core requirement.** The JSON-snapshot interpreter is a standard Temporal pattern. Its feasibility on the Workflow SDK is not verified, and dynamic workflows there are experimental.
4. **Lower lock-in.** Temporal is open source, so a later self-hosted deployment remains possible. That matters if the "self-hosted" positioning is kept in any form.
5. **Honest costs.** Option A needs a worker host and a Temporal Cloud bill, and it accepts that the Temporal UI is SaaS rather than private. These are real trade-offs and need owner approval.

Suggested worker-host approach:
- **Evaluate Vercel Daemons first**, because it is single-vendor. Run the Worker Runtime in a project separate from the API, so it does not receive the DB credentials.
- **Keep Render or Fly.io as the fallback** if the spike shows a problem, or if beta status and production-only behaviour are unacceptable.

Suggested next steps (only after owner approval):
1. Owner decides the open questions in §10, at least 1–5.
2. Run a time-boxed spike, with no production code, to confirm:
   - a TypeScript Temporal worker connects to Temporal Cloud from the chosen host and survives restarts;
   - NestJS runs on Vercel with the cookie and CSRF setup.
3. Draft ADRs that supersede 013, 015, 016 and 017, and amend 001 and 019. Then update the deployment docs, README and CLAUDE.md.

---

## 12. Sources (checked 2026-11-30)

**Vercel**
- https://vercel.com/docs/frameworks/frontend/vite
- https://vercel.com/docs/frameworks/backend/nestjs
- https://vercel.com/docs/frameworks/backend/express
- https://vercel.com/docs/functions/limitations
- https://vercel.com/docs/fluid-compute
- https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package
- https://vercel.com/docs/daemons
- https://vercel.com/docs/daemons/limits
- https://vercel.com/docs/background-workers
- https://vercel.com/kb/guide/vercel-functions-containers-daemons
- https://vercel.com/docs/workflows
- https://vercel.com/docs/workflows/concepts
- https://vercel.com/docs/workflows/pricing
- https://workflow-sdk.dev/docs/deploying
- https://workflow-sdk.dev/v5/docs/advanced/dynamic-workflows
- https://vercel.com/blog/workflow-sdk-5
- https://vercel.com/docs/queues
- https://vercel.com/docs/sandbox
- https://vercel.com/docs/sandbox/pricing
- https://vercel.com/docs/cron-jobs/usage-and-pricing
- https://vercel.com/docs/postgres
- https://vercel.com/docs/environment-variables
- https://vercel.com/docs/environment-variables/sensitive-environment-variables
- https://vercel.com/docs/oidc
- https://vercel.com/docs/deployment-protection
- https://vercel.com/docs/networking/static-ips
- https://vercel.com/docs/domains/working-with-ssl

**Temporal**
- https://temporal.io/pricing
- https://docs.temporal.io/cloud/pricing
- https://docs.temporal.io/cloud/limits
- https://docs.temporal.io/cloud/overview
- https://docs.temporal.io/workers
- https://docs.temporal.io/serverless-workers
- https://temporal.io/changelog/serverless-workers-lambda-public-preview
- https://docs.temporal.io/develop/typescript/workers/serverless-workers/aws-lambda
- https://docs.temporal.io/develop/typescript/client/temporal-client
- https://docs.temporal.io/develop/typescript/workflows/message-passing
- https://docs.temporal.io/develop/typescript/workflows/versioning
- https://docs.temporal.io/worker-versioning
- https://docs.temporal.io/production-deployment/worker-deployments/worker-versioning
- https://docs.temporal.io/encyclopedia/detecting-workflow-failures
- https://docs.temporal.io/develop/typescript/testing-suite
- https://docs.temporal.io/cloud/connectivity
- https://docs.temporal.io/cloud/api-keys
- https://docs.temporal.io/cloud/certificates
- https://docs.temporal.io/cloud/users
- https://docs.temporal.io/cloud/saml
- https://docs.temporal.io/cloud/metrics/openmetrics/
- https://docs.temporal.io/cloud/audit-logging
- https://docs.temporal.io/cloud/export

**Worker hosting**
- https://render.com/docs/background-workers
- https://render.com/pricing
- https://render.com/docs/deploys
- https://render.com/docs/private-network
- https://docs.railway.com/reference/private-networking
- https://docs.railway.com/reference/static-outbound-ips
- https://docs.railway.com/reference/pricing/plans
- https://docs.fly.io/machines/guides-examples/machine-restart-policy/
- https://docs.fly.io/about/pricing
- https://docs.cloud.google.com/run/docs/deploy-worker-pools
- https://aws.amazon.com/fargate/pricing/
- https://learn.microsoft.com/en-us/azure/container-apps/scale-app
- https://azure.microsoft.com/en-us/pricing/details/container-apps/

**PostgreSQL and Drizzle**
- https://neon.com/docs/connect/connection-pooling
- https://neon.com/docs/serverless/serverless-driver
- https://neon.com/docs/manage/databases
- https://neon.com/docs/manage/roles
- https://neon.com/pricing
- https://supabase.com/docs/guides/database/connecting-to-postgres
- https://supabase.com/docs/guides/database/postgres/roles
- https://supabase.com/pricing
- https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy.html
- https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.BackupRetention.html
- https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html
- https://orm.drizzle.team/docs/get-started-postgresql
- https://orm.drizzle.team/docs/connect-neon
- https://orm.drizzle.team/docs/connect-supabase
