# ForgeOps — Zero-Budget Architecture Spike Plan (local proof of concept)

- **Status:** Plan only. Nothing has been built, deployed or decided. No ADR has been created or changed.
- **Date:** 2026-11-30 (revision P3-C; free-tier facts checked on this date)
- **Input:** `docs/VERCEL_FIRST_ARCHITECTURE_EVALUATION.md`, ADR-001, 004, 005, 007, 010, 013, 015, 016, 017, 019, `docs/WORKER_SECURITY_MODEL.md`, `DEPLOYMENT_ARCHITECTURE.md`.
- **Purpose:** build a **local proof of concept** of the ForgeOps orchestration design at **$0**, and use free tiers only where their current limits and terms allow. This plan does **not** prove production readiness.

---

## 0. Budget constraint (confirmed by the project owner)

**Absolute infrastructure and testing budget: $0 USD.** No paid service, subscription, plan, credit, trial or infrastructure may be used.

Rules:

1. **No billing is activated** on any account, and no payment method is added.
2. **No paid trial is accepted**, even if it starts at $0. Any sign-up step that asks for a card or starts a trial is stopped.
3. **No paid resource is created.**
4. Any test that needs a paid service is classified **Blocked — Paid Service Required**. It is kept in the plan, not deleted, and it is not replaced by an assumption.
5. Free tiers are used **only where their current limits and terms allow** (§7).
6. Free-tier results never stand in for production capacity, reliability or terms.
7. **Security requirements are not weakened** to fit a free tier or a local setup.

---

## 1. Classification of experiments

Each experiment and criterion has a **classification**, which is the best proof it can reach at $0, and a **current status**.

| Classification | Meaning |
|---|---|
| **Locally Verified** | Can be proven on the developer machine, using the local Temporal dev server or the TypeScript SDK test environment, local workers and local PostgreSQL. |
| **Free-Tier Verified** | Can be proven on Vercel Hobby and/or Neon Free, within their current limits and terms. |
| **Blocked — Paid Service Required** | Cannot be tested at $0. The capability stays unverified. |
| **Not Yet Tested** | Current status of every experiment that is not blocked. Nothing has been run yet. Some also wait on an owner decision, noted next to them. |

The classification shows what kind of proof a test **can** reach. A test counts as Locally Verified or Free-Tier Verified only after it has run and passed.

Source labels:

- **[Verified]** — stated in official documentation (§11).
- **[Not verified]** — not found there.
- **[Estimate]** — reasoning only.

---

## 2. Local proof of concept vs. production readiness

| | Local proof of concept (this plan) | Production readiness |
|---|---|---|
| Goal | Show that the design works: module boundaries, ADR-001 result path, approvals, pinning, idempotency, Worker Runtime isolation | Show that ForgeOps can run for real users on hosted infrastructure |
| Can be done at $0 | **Yes**, mostly locally, with limited free-tier checks | **No.** See below |
| Result of this spike | Design Go / No-go | **Not concluded** |

**The complete architecture cannot be deployed to production for free.**

- A hosted Temporal is required, and both options cost money or break a constraint:
  - Temporal Cloud is paid.
  - Self-hosting Temporal needs a server, and no VPS is allowed.
- The Temporal CLI dev server "is not intended for production use" [Verified].
- An always-on worker host is required, and none is available at $0:
  - Render Background Workers have no free instance type [Verified].
  - Fly.io needs a card after a one-time $1 credit that expires after 7 days [Verified].
  - Vercel Daemons are free on Hobby [Verified], but they would still need a hosted Temporal to connect to.
- Vercel Hobby is limited to "personal or non-commercial use" [Verified], so it is not a production plan for a commercial product.

These facts mean that **production hosting under a $0 budget is an open product decision (§10, Q2)**. This spike does not resolve it.

---

## 3. Architecture under test

### 3.1 Local environment

```mermaid
flowchart LR
  subgraph Dev[Developer machine - $0]
    API[NestJS 11 + Express<br/>local process<br/>Temporal client]
    TS[Temporal CLI dev server<br/>--db-filename for persistence<br/>gRPC 7233, Web UI 8233]
    CPW[Control Plane Worker<br/>TRUSTED<br/>Execution public interface]
    WR[Worker Runtime<br/>UNTRUSTED<br/>no DB creds, no Temporal creds,<br/>no API creds]
    PG[(Local PostgreSQL<br/>Testcontainers - ADR-018)]
  end
  API -- start / signal approvals --> TS
  CPW -- polls --> TS
  API --> PG
  CPW -- Execution public interface --> PG
  CPW -- dispatch allowlisted activity<br/>channel design = Q3 --> WR
  WR -. no connection .-x PG
  WR -. no connection .-x TS
```

The link between the Control Plane Worker and the Worker Runtime depends on decision Q3 (§3.3). The diagram shows candidate 1 only because it is the only candidate that meets every boundary in §3.2. It is **not** a decision.

### 3.2 Free-tier environment

```mermaid
flowchart LR
  Browser((Browser)) -- HTTPS --> V[Vercel Hobby<br/>SPA + NestJS Function]
  V -- Drizzle via Neon pooler --> N[(Neon Free)]
  V -. Blocked - Paid Service Required .-x T[Hosted Temporal]
```

Vercel never reaches the local machine:

- No tunnel to the local Temporal dev server.
- No exposure of the local Temporal dev server to the internet.

The dev server has no documented authentication [Not verified], so exposing it would weaken security.

### 3.3 Security boundaries (non-negotiable)

**Control Plane Worker — trusted**

- May access the ForgeOps DB, but only through authorized module interfaces.
- Persists results **only** through the Execution module's public interface, idempotently by `executionId + stepId + attempt` (ADR-001).
- Must not execute arbitrary user-supplied shell commands.

**Worker Runtime — untrusted executor**

- **No database credentials.**
- **No Temporal credentials.**
- **Cannot approve or signal workflows.**
- **Cannot directly change execution state.** Any result it returns is validated and persisted by the Control Plane Worker through Execution.
- Runs only allowlisted, credential-free activities from the Activity Registry (ADR-004, ADR-011). It cannot bypass Registry restrictions (ADR-008).

The two roles are **never merged** without an explicit security analysis.

**Isolation model: decided (Q3 resolved, P3-I, recorded in [ADR-021](adr/021-worker-runtime-outside-temporal.md)).** The owner selected **Worker Runtime outside Temporal**:

- The trusted Control Plane Worker runs the Temporal interpreter and the control activities.
- It dispatches each allowlisted activity to the Worker Runtime as a signed, one-time job.
- The result comes back in the response, and the Control Plane Worker validates it and records it through Execution.

This amends ADR-001, ADR-002 and ADR-004. The dispatch protocol details in ADR-021 §4 are a **recommended design, not yet approved**. The spike prototypes that recommended design locally. Its open points (ADR-021 §7) are recorded as spike findings, not decided by the spike.

### 3.4 Where spike code lives
**Decided (Q4, revised by the owner 2026-11-30):** spike and smoke-test code lives in this repository on **`main`**. **No separate spike branches** are created.

- This replaces the earlier P3-I decision (a temporary Git branch, never merged into `main`).
- Spike code stays in clearly labelled, self-contained folders and is not wired into any application build. The first one is `smoke-tests/temporal/` (a local Temporal SDK smoke test).
- Being on `main` does **not** make spike code an approved design. Every prototype choice is still recorded as a finding for owner approval (§9).
- The folder layout for the experiments (E2–E9) is not decided yet.

---

## 4. Test scenarios

Experiment IDs are kept from earlier revisions. Unavailable parts are marked as blocked, not deleted.

| ID | Experiment | Classification | Current status |
|---|---|---|---|
| E1 | NestJS 11 + Express on a Vercel Function | Free-Tier Verified | Not Yet Tested (needs Q1) |
| E2-L | API ↔ local Temporal | Locally Verified | Not Yet Tested |
| E2-F | Vercel Function ↔ hosted Temporal | **Blocked — Paid Service Required** | Blocked |
| E3-L | Control Plane Worker lifecycle, local | Locally Verified | Not Yet Tested |
| E3-H | Worker lifecycle on a managed host | **Blocked — Paid Service Required** | Blocked |
| E4 | Control Plane result persistence through Execution | Locally Verified | Not Yet Tested |
| E5a | Worker Runtime has no DB credentials; allowlist enforced | Locally Verified | Not Yet Tested |
| E5b | Worker Runtime has no Temporal credentials, cannot signal or approve, cannot change execution state | Locally Verified (prototype of the ADR-021 model) | Not Yet Tested |
| E5c | Temporal credential scoping on a real hosted server | **Blocked — Paid Service Required** | Blocked |
| E6 | Durable wait and resume after human approval | Locally Verified | Not Yet Tested |
| E7a | Definition pinning (ADR-004/005) | Locally Verified | Not Yet Tested |
| E7b | Worker code pinning on the local dev server | Locally Verified (may be Inconclusive) | Not Yet Tested |
| E7c | Worker code pinning with hosted workers | **Blocked — Paid Service Required** | Blocked |
| E8-F | Vercel Function timeout | Free-Tier Verified | Not Yet Tested (needs Q1) |
| E8-L | Idempotent start and Temporal-unavailable handling, local | Locally Verified | Not Yet Tested |
| E8-H | Retry behaviour against hosted Temporal from Vercel | **Blocked — Paid Service Required** | Blocked |
| E9 | Vercel Function ↔ Neon Free with Drizzle | Free-Tier Verified | Not Yet Tested (needs Q1) |

### E1 — NestJS 11 + Express on a Vercel Function (Free-Tier Verified)
1. Deploy a minimal NestJS 11 app to Vercel Hobby with:
   - a health endpoint;
   - one authenticated endpoint;
   - a cookie + CSRF round trip, using a test user (ADR-010).
2. Serve the SPA from the same project and domain. Record which routing setup works.
3. Record cold and warm latency.
4. Send a body above 4.5 MB to confirm the documented limit.

Stay within Hobby limits. If the project is paused, record Inconclusive and stop. Never upgrade.

### E2 — API ↔ Temporal
- **E2-L (Locally Verified):** a local NestJS process starts a workflow and sends a signal and an update to the local dev server. The client connection is created once at module scope and reused.
- **E2-F (Blocked — Paid Service Required):** a Vercel Function talking to a hosted Temporal.

### E3 — Worker lifecycle
- **E3-L (Locally Verified):** run the Control Plane Worker, and the Worker Runtime if the Q3 model uses a long-running process, as local processes.
  - Record startup.
  - Send SIGTERM during work; confirm graceful shutdown.
  - Kill the process (crash) and restart it; confirm work continues.
  - Restart the dev server (`--db-filename`); confirm reconnection.
- **E3-H (Blocked — Paid Service Required):** the same on a managed host, including platform auto-restart and its shutdown grace period.

### E4 — Control Plane result persistence through Execution (Locally Verified)
1. A step result reaches the Control Plane Worker.
2. It calls a minimal Execution interface, which writes the result to local PostgreSQL with key `executionId + stepId + attempt`.
3. A duplicate delivery of the same logical attempt leaves one stored result.
4. A new logical attempt produces a new key (ADR-001 F6).

### E5 — Worker Runtime isolation
- **E5a (Locally Verified):**
  1. Start the Worker Runtime with an environment that holds no DB connection string, no Temporal address or key, and no API credentials.
  2. A DB connection attempt fails.
  3. An allowlisted, credential-free activity succeeds.
  4. An unregistered activity is rejected.
  5. There is no shell-execution path.
- **E5b (Locally Verified):** prototype the ADR-021 model, with signed one-time jobs and the result in the response. Show that the Worker Runtime:
  1. has no Temporal client configuration and cannot reach the Temporal frontend;
  2. cannot start, signal, update or approve a workflow;
  3. cannot reach the API's approval endpoints with any credential;
  4. cannot write execution state. Only the Control Plane Worker writes it, through Execution, after validating the result.
- **E5c (Blocked — Paid Service Required):** credential-scope tests on a hosted Temporal server (for example Temporal Cloud namespace permissions).

### E6 — Durable wait and resume after human approval (Locally Verified)
1. Start a workflow with a sensitive step on the local dev server (`--db-filename`). It waits for approval.
2. Execution sets `WAITING_FOR_APPROVAL`.
3. While it waits, restart both workers, the API and the dev server.
4. After at least 30 minutes, a **second** test Owner approves through the API.
   - Approvals records the decision (ADR-009).
   - Execution signals Temporal (ADR-007).
   - The workflow resumes.
5. Repeat for the other outcomes:
   - self-approval (expect rejection);
   - rejection (expect FAILED and an audit record);
   - test timeout of **2 minutes**, spike only (expect TIMED_OUT and an audit record).
6. Long timers can use `TestWorkflowEnvironment.createTimeSkipping`. This is not supported on ARM, except Apple silicon via Rosetta 2 [Verified].

### E7 — Version pinning
- **E7a (Locally Verified):**
  1. Start on v1.
  2. Publish v2 while v1 waits.
  3. The run completes on the v1 snapshot.
  4. A missing, draft or mismatched `workflowVersionId` is rejected (API_DESIGN §5).
- **E7b (Locally Verified, may be Inconclusive):** Worker Versioning (Pinned) on the local dev server. Local support is [Not verified].
- **E7c (Blocked — Paid Service Required):** worker code pinning with hosted workers during a deployment.

### E8 — Timeout and retry behaviour
- **E8-F (Free-Tier Verified):** an endpoint that sleeps past the 300 s Hobby limit returns 504 `FUNCTION_INVOCATION_TIMEOUT` [Verified]. It leaves no partial record in Neon.
- **E8-L (Locally Verified):**
  - A retried execution-start request creates exactly one workflow and one execution record.
  - When the dev server is stopped during a start, the API returns the API_DESIGN §8 error structure and leaves no orphan record.
- **E8-H (Blocked — Paid Service Required):** the same behaviour against hosted Temporal from a Vercel Function.

### E9 — Vercel Function ↔ Neon Free with Drizzle (Free-Tier Verified)
1. Queries go through the Neon pooler.
2. Migrations run over a direct connection with a separate migration role, run locally.
3. The runtime role cannot run DDL.
4. Record the cold-resume latency after the 5-minute auto-suspend.
5. Stay within 100 CU-hours and 1 GB.

---

## 5. Pass / fail criteria

A criterion is **Pass** only if it was observed and recorded. Anything not observed is **Inconclusive**. Criterion IDs are kept from earlier revisions. C27 is new.

| Area | ID | Criterion | Classification | Current status | Pass when |
|---|---|---|---|---|---|
| Vercel API | C1 | Deployment | Free-Tier Verified | Not Yet Tested | NestJS 11 + Express deploys to Vercel Hobby with documented config only. |
| | C2 | Request handling | Free-Tier Verified | Not Yet Tested | 100 sequential health requests return 2xx; p95 warm latency recorded. |
| | C3 | Same-origin session | Free-Tier Verified | Not Yet Tested | Secure/HttpOnly/SameSite cookie and CSRF round trip works with SPA and API on one domain. |
| Database | C4 | Function → Neon | Free-Tier Verified | Not Yet Tested | Drizzle queries succeed through the pooler; cold-resume latency recorded; runtime role cannot run DDL. |
| Temporal | C5 | Local client | Locally Verified | Not Yet Tested | Start, signal and update succeed 20/20 against the local dev server. |
| | C6 | Hosted client from Vercel | **Blocked — Paid Service Required** | Blocked | — |
| Worker lifecycle | C7 | Local lifecycle | Locally Verified | Not Yet Tested | Worker starts within 60 s; SIGTERM loses no task; after crash and restart, work continues; reconnects after dev server restart. |
| | C8 | Managed host lifecycle | **Blocked — Paid Service Required** | Blocked | — |
| Durability | C9 | Recovery | Locally Verified | Not Yet Tested | A workflow survives restarts of workers, API and dev server while running and while waiting, and completes correctly. |
| Result persistence | C10 | ADR-001 path | Locally Verified | Not Yet Tested | Only the Control Plane Worker writes results, through Execution; a duplicate gives one result; a new logical attempt gives a new key. |
| Isolation | C11 | No DB credentials | Locally Verified | Not Yet Tested | Worker Runtime env has no DB credentials; a connection attempt fails. |
| | C12 | Activity allowlist | Locally Verified | Not Yet Tested | Unregistered activity rejected; no shell-execution path. |
| | C13 | No Temporal credentials; cannot signal or approve | Locally Verified | Not Yet Tested | Worker Runtime has no Temporal configuration, cannot reach the Temporal frontend, and every attempt to start, signal, update or approve fails. |
| | C14 | Credential scoping on a hosted server | **Blocked — Paid Service Required** | Blocked | — |
| | **C27** | Cannot directly change execution state | Locally Verified | Not Yet Tested | Worker Runtime has no path to write execution state; an invalid or forged result is rejected by the Control Plane Worker; state changes appear only via Execution. |
| Approval | C15 | Wait and resume | Locally Verified | Not Yet Tested | A run waits ≥ 30 min, survives restarts, and resumes only after approval by a different Owner; self-approval rejected. |
| | C16 | Outcomes | Locally Verified | Not Yet Tested | Rejection ends FAILED; test timeout ends TIMED_OUT; both audited. |
| Version pinning | C17 | Definition | Locally Verified | Not Yet Tested | A run started on v1 completes on v1 after v2 is published. |
| | C18 | API validation | Locally Verified | Not Yet Tested | Missing, draft or mismatched version IDs rejected with the API_DESIGN §8 structure. |
| | C19 | Worker code (local) | Locally Verified | Not Yet Tested | Pinned run finishes on its original build, or Inconclusive if unsupported locally. |
| | C20 | Worker code (hosted) | **Blocked — Paid Service Required** | Blocked | — |
| Timeouts | C21 | Function timeout | Free-Tier Verified | Not Yet Tested | Slow request returns 504 at the Hobby limit; no partial record. |
| | C22 | Idempotent start | Locally Verified | Not Yet Tested | A retried start creates exactly one workflow and one execution record. |
| Observability | C23 | Local logs | Locally Verified | Not Yet Tested | Pino JSON logs from API and both workers trace one execution by execution ID. |
| | C24 | Vercel logs | Free-Tier Verified | Not Yet Tested | API errors visible in Vercel runtime logs (1-hour retention on Hobby). |
| | C25 | Temporal UI (local) | Locally Verified | Not Yet Tested | Run history, pending signals and failures are visible in the local Web UI. The UI is bound to localhost only and never exposed (ADR-017). |
| | C26 | Hosted Temporal UI access model (ADR-017 replacement) | **Blocked — Paid Service Required** | Blocked | — |

**Result rules:**
- **Local design Go:** these criteria all Pass:
  - C5, C7, C9, C10, C11, C12, C13, C15, C16, C17, C18, C22, C23, C25 and C27;
  - C19 may be Inconclusive.
- **Free-tier checks Go:** C1–C4, C21 and C24 Pass. These are optional if Q1 is not confirmed.
- **No-go:** any of C5, C9, C10, C11, C13, C15 or C27 fails.
- **Production readiness:** **not concluded.** C6, C8, C14, C20 and C26 remain Blocked — Paid Service Required.

---

## 6. Capabilities blocked by paid services

| # | Capability | Why blocked | Blocks |
|---|---|---|---|
| 1 | Vercel Function → hosted Temporal | Needs Temporal Cloud or a hosted Temporal server; no VPS | C6, E2-F, E8-H |
| 2 | Always-on worker on a managed host (start, auto-restart, shutdown grace, reconnection) | No free always-on host that can reach a hosted Temporal | C8, E3-H |
| 3 | Temporal credential scoping on a real server | Needs a hosted, authenticated Temporal | C14, E5c |
| 4 | Worker code pinning during a hosted deployment | Needs hosted Temporal and hosted workers | C20, E7c |
| 5 | Hosted Temporal UI access model (ADR-017 replacement) | Needs a hosted Temporal | C26 |
| 6 | Hosted Temporal limits and cost per execution | Needs a hosted Temporal | — |
| 7 | Production plan limits and terms on Vercel (commercial use, longer durations, log retention, static IPs) | Paid plans | — |
| 8 | Production database features (PITR beyond 6 hours, no auto-suspend, more storage and compute) | Paid plans | — |
| 9 | Private connectivity and static egress | Paid add-ons | — |
| 10 | End-to-end hosted flow (browser → Vercel → hosted Temporal → hosted workers → database) | Combination of 1 and 2 | — |

---

## 7. Time and cost

### Time [Estimate]

| Activity | Days |
|---|---|
| Local setup (Temporal CLI, local PostgreSQL, skeleton) | 0.5–1 |
| E2-L, E3-L, E4, E5a | 1–1.5 |
| E5b, C13 and C27 (ADR-021 prototype) | 1–1.5 |
| E6, E7a/E7b, E8-L | 1–1.5 |
| E1, E8-F, E9 (only if Q1 is confirmed) | 0.5–1 |
| Write-up | 0.5 |
| **Total** | **4.5–7** |

### Cost
**Spike cost: $0.**

**Production cost: not estimated.** A production deployment of the complete architecture is **not possible at $0** under the current constraints (§2).

| Resource | Cost | Limits / conditions |
|---|---|---|
| Temporal CLI dev server, TypeScript SDK test environment | No service fee; runs locally [Estimate: licence and cost are not stated on the pages checked] | Development only, not production [Verified] |
| Local PostgreSQL via Testcontainers (ADR-018) | No service fee | Runs on Rancher Desktop with the dockerd (moby) engine (Q5 resolved, runtime verified locally; S0 passed locally, §7.1). |
| Rancher Desktop | No price, subscription or paid tier on the official pages. Apache-2.0 open source [Verified]. An explicit "free of charge" statement was not found [Not verified]. | Local only. Docker Desktop is **not** required. |
| Vercel Hobby | $0. Pauses instead of billing [Verified] | Personal / non-commercial use only [Verified] (Q1). 300 s max duration, 1M invocations, 4 Active CPU-hours per month, 1-hour log retention [Verified]. Decline any trial. |
| Neon Free | $0. No card [Verified] | 100 CU-hours per project per month, 1 GB per project, 6-hour history, auto-suspend after 5 min. Suspends instead of billing [Verified]. |
| GitHub | Owner's existing account | — |

**Not used (paid or needs billing):** Temporal Cloud, Vercel Pro, Render, Fly.io, paid database plans, any trial credit, Docker Desktop.

### 7.1 Local container runtime — Rancher Desktop with dockerd (moby) (Q5)

**Decision (P3-K):** Rancher Desktop with the **dockerd (moby)** container engine.

**Status:** Q5 resolved. Rancher Desktop with dockerd (moby) is the selected local runtime.

| Item | Status |
|---|---|
| Runtime installed and verified | **Done** — installed and verified on the owner's Windows machine (see "Verified environment" below). |
| Testcontainers compatibility | **Locally Verified** with `testcontainers@11.14.0` and `@testcontainers/postgresql@11.14.0` on Node.js 20.20.0 (S0, below). |
| PostgreSQL container smoke test (S0) | **Completed — Locally Verified.** Two consecutive runs passed, with cleanup confirmed (see "S0" below). |

**Scope of this verification:** it proves only that a local Docker-compatible runtime, Testcontainers and a PostgreSQL container work together on the owner's machine. It says nothing about production hosting feasibility, which stays unresolved (Q2, §2). The $0 budget constraint (§0) is unchanged: Rancher Desktop is used locally at no cost, and Docker Desktop is not used.

#### Verified environment (owner's Windows machine, reported by the owner 2026-11-30)

| Component | Value |
|---|---|
| OS | Windows 11, build 26100.9711 |
| WSL 2 | 2.5.9.0 |
| WSL kernel | 6.6.87.2-1 |
| Rancher Desktop | 1.25.0 |
| Container engine | Moby (dockerd) |
| Docker CLI | 28.3.3 |
| Docker Engine | 29.9.2 |
| Docker "Operating System" (from `docker info`) | Rancher Desktop WSL Distribution |
| Kubernetes | Disabled |
| Node.js | 20.20.0 |
| npm | 10.8.2 |

Checks reported as successful:
- Docker API connection from PowerShell, with `DOCKER_HOST` set as described below;
- `docker info`;
- `docker ps`.

Rancher Desktop settings were checked with `rdctl list-settings`. Kubernetes was disabled with:

```powershell
rdctl set --kubernetes.enabled=false
```

#### Why dockerd (moby) and not containerd
- With **containerd**, Rancher Desktop provides containers through `nerdctl` and containerd namespaces. It does **not** expose a Docker-compatible API [Verified].
- Rancher Desktop's own Testcontainers guide says containerd mode "will not work with Testcontainers" [Verified].
- With **dockerd (moby)**, Rancher Desktop "enables the Docker API and the use of the Docker CLI" [Verified]. Testcontainers needs exactly that API.
- Only one engine runs at a time [Verified].

#### Windows prerequisites

| Prerequisite | Requirement | Source status |
|---|---|---|
| Windows version | Windows 11, Home edition included, with latest updates; or Windows Server 2025. **Windows 10 is not listed** on the current page. | [Verified] |
| WSL | Windows Subsystem for Linux must be installed **before** running the Rancher Desktop installer. Only **WSL 2** distributions are supported. | [Verified] |
| Hardware virtualization | The machine must have virtualization capabilities, and they must be enabled in firmware. | [Verified] that it is required. How to enable it depends on the machine. |
| Resources | 8 GB RAM and 4 CPUs recommended. No hard minimum is stated. | [Verified] |
| Network | A persistent internet connection is required. It is also needed to pull container images. | [Verified] |
| Conflicts | Docker Desktop may be installed alongside, but must **not** run at the same time. A leftover Docker Desktop CLI context can interfere. | [Verified] for running together; the context issue is reported in a community issue only [Not verified] |

The owner's machine runs Windows 11 (build 26100.9711) with WSL 2 (2.5.9.0), and Rancher Desktop 1.25.0 installed and ran on it (see "Verified environment" above). Whether the machine meets Rancher Desktop's "latest updates" wording was not checked separately.

#### Native PowerShell Docker API configuration
With the moby engine on native Windows, Rancher Desktop's Testcontainers guide sets one variable [Verified]:

```powershell
$env:DOCKER_HOST = "npipe:////./pipe/docker_engine"
```

- **Verified on the owner's machine:** with this variable set in PowerShell, the Docker CLI connected to the Rancher Desktop dockerd engine, and `docker info` and `docker ps` succeeded.
- **Scope:** this sets the variable for the current PowerShell session only. Making it persistent is the owner's choice. Do not store it in the repository.
- **Other variables:** per the same guide, no other variables are needed on native Windows, and container ports are reachable on `localhost` [Verified]. Leave `TESTCONTAINERS_HOST_OVERRIDE` and `TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE` unset unless the smoke test shows a need.
- **Testcontainers for Node:** its source has a Windows named-pipe strategy that defaults to `npipe:////./pipe/docker_engine` [Verified in source code, not in documentation]. With `DOCKER_HOST` set to this value in PowerShell, `testcontainers@11.14.0` reached Rancher Desktop's dockerd and S0 passed [Locally Verified, S0]. Behaviour with other Testcontainers versions is [Not verified].
- **Version note:** the Rancher Desktop guide recommends Testcontainers 2.0 or later to avoid a "client version 1.32 is too old" error. It does not say which language library this applies to [Not verified for Node].

#### Verifying the runtime (owner runs manually)

**Status:** run by the owner. `docker info` and `docker ps` succeeded, and the Docker API connection succeeded. Client version 28.3.3 and Engine version 29.9.2 were reported; a separate `docker version` result was not reported. Keep these commands as the re-check after a restart or a Rancher Desktop upgrade.

| Command | Expected result if the runtime is ready |
|---|---|
| `docker version` | Shows both a **Client** and a **Server** section. A missing Server section means the CLI cannot reach dockerd. |
| `docker info` | Reports server details without an error. The OS or kernel information shows the Rancher Desktop VM rather than Docker Desktop. |
| `docker ps` | Returns a table header, possibly empty, without an error. |

If any command fails:
1. Confirm the engine is **dockerd (moby)**, not containerd.
2. Confirm Rancher Desktop has finished starting.
3. Confirm `$env:DOCKER_HOST` is set in this PowerShell session.
4. Confirm Docker Desktop is not running.

#### S0 — Testcontainers compatibility smoke test (prerequisite, completed)

S0 must **pass before** any experiment that uses Testcontainers PostgreSQL: E4, E5a, E6, E7a, E8-L and the parts of E2-L, E3-L and E5b that use the local database.

**Classification:** Locally Verified. **Current status:** Completed — Locally Verified (two consecutive passing runs, reported by the owner 2026-11-30).

Planned steps (the plan first placed the test on the temporary spike branch; it was instead run in an isolated temporary directory outside the repository — see "Test location" and "Q4 and S0 are separate" below):
1. From native PowerShell, with `DOCKER_HOST` set as above, a minimal Testcontainers test starts a PostgreSQL container.
2. It connects on the mapped `localhost` port and runs `SELECT 1`.
3. It stops the container. Testcontainers' cleanup container (Ryuk) removes leftovers.
4. Run it twice in a row to confirm repeatability.

Pass when:
- the container starts and the query returns 1;
- `docker ps -a` afterwards shows no leftover test containers;
- no extra environment variables were needed, or any that were needed are recorded as a finding;
- the Testcontainers library version and the Rancher Desktop version are recorded.

If it fails, record the error and treat all dependent experiments as **Blocked by S0**. A paid or alternative runtime is **not** used as a substitute without an owner decision.

##### S0 result — Completed, Locally Verified

**Test location.** S0 was intentionally run in an isolated temporary directory **outside** the ForgeOps repository, on the owner's machine (`%LOCALAPPDATA%\Temp\forgeops-s0-testcontainers`). Nothing was installed in the repository, and no test code was added to it.

**Q4 and S0 are separate.** S0 was not spike code. It was a prerequisite smoke test of the local runtime, so it ran outside the repository on purpose. It was run under the earlier Q4 decision (temporary branch). Q4 has since been revised: spike code now lives on `main`, with no separate branches (§3.4, §10). The experiments (E2–E9) follow the revised Q4.

**Environment.** As listed in "Verified environment" above: Windows 11 build 26100.9711, WSL 2.5.9.0 (kernel 6.6.87.2-1), Rancher Desktop 1.25.0 with Moby (dockerd), Docker CLI 28.3.3, Docker Engine 29.9.2, Node.js v20.20.0, npm 10.8.2, Kubernetes disabled. Docker API reached from PowerShell through `DOCKER_HOST=npipe:////./pipe/docker_engine`.

**Pinned test dependencies.**

| Package | Version |
|---|---|
| `@testcontainers/postgresql` | 11.14.0 |
| `testcontainers` | 11.14.0 |
| `undici` | 7.30.2 |
| `pg` | 8.23.1 |

**PostgreSQL image:** `postgres:16-alpine`.

**What the test does.**
1. Starts a PostgreSQL container with Testcontainers.
2. Connects with the `pg` client.
3. Runs `SELECT 1 AS result`.
4. Checks that the result is `1`.
5. Closes the database client.
6. Stops the PostgreSQL container.

**Results — two consecutive runs, both passed.** In each run:
- the PostgreSQL container started;
- the database connection succeeded;
- `SELECT 1` returned `1`;
- the test printed `S0 PostgreSQL smoke test: PASS`;
- the PostgreSQL container was cleaned up.

**Cleanup check.** The test's own cleanup stopped the PostgreSQL container. The Ryuk helper container was still visible right after the test and disappeared after approximately 15 seconds. The final Docker inspection showed no remaining Testcontainers containers and no remaining containers based on `postgres:16-alpine`. Re-checks of leftover containers should allow for this short Ryuk delay.

**Pass criteria (above):** all met. Only `DOCKER_HOST` was set; no other environment variables were reported as needed. Library and runtime versions are recorded above.

**Finding — Testcontainers version and Node.js 20.** The first attempt used Testcontainers `12.2.2`, the latest release at the time. Its Node.js engine requirement was higher than Node.js 20, so it was incompatible with the owner's Node.js `20.20.0`. The pinned `11.14.0` release worked on Node.js `20.20.0` in this environment. Only these two versions were tried; compatibility of other versions is [Not verified]. Any later spike code on Node.js 20 should pin a version tested on Node.js 20, such as `11.14.0`, or the Node.js version must be revisited (owner decision).

**Finding — npm audit warnings.** npm reported **9 moderate vulnerabilities** while installing the temporary test dependencies. They belong to the isolated temporary test setup, **not** to ForgeOps project dependencies (the repository has none installed for this test). `npm audit fix` was **not** run. If these packages are later added to spike code, the advisories should be reviewed then.

**Scope of this result.** S0 verifies local Testcontainers + PostgreSQL compatibility with the current Rancher Desktop Moby environment on this machine. It does **not** prove:
- production hosting feasibility (Q2 stays open);
- the production deployment architecture (still under review; no ADR approved);
- the Worker Runtime design — S0 does not exercise the Worker Runtime, and the ADR-021 protocol open points (§9) and the isolation experiments (E5) remain untested.

#### Kubernetes disabled
Kubernetes is **disabled** in Rancher Desktop on the owner's machine (`rdctl set --kubernetes.enabled=false`). It is unnecessary for the current MVP testing scope: the spike needs only the container engine for Testcontainers PostgreSQL, and Kubernetes is out of scope for the MVP. Disabling it also lowers resource use [Verified]. It can also be turned off in Preferences → Kubernetes → uncheck "Enable Kubernetes".

#### Known Windows caveats [Verified, Rancher Desktop FAQ and troubleshooting]
- After hibernation, WSL can make Rancher Desktop unresponsive. Workaround: `wsl --shutdown`, restart the LxssManager service, then restart Rancher Desktop.
- A subnet or route conflict error is fixed with `wsl --shutdown`. This stops all WSL distros.
- Containers that reach host services through `host.docker.internal` may need a firewall rule on the "vEthernet (WSL)" interface.

---

## 8. Accounts and credentials

| Account | Owner action | Credentials | Stored in |
|---|---|---|---|
| Local machine | Install Temporal CLI (pending). Rancher Desktop with the dockerd (moby) engine is installed and verified (§7.1). No account or sign-in is needed for Rancher Desktop [Not verified]. | Test-only local values | Local, git-ignored env file; never committed |
| Vercel (Hobby) — only if Q1 is confirmed | Use Hobby. **No billing; decline trials** | — | — |
| Neon (Free) — only if Q1 is confirmed | One spike project; no card | Runtime role and migration role | Runtime role as a Vercel Secret env var; migration role used locally only |
| GitHub | Spike code on `main`, no separate spike branches (Q4, revised 2026-11-30) | Vercel Git integration | — |

Rules:
- The **owner** creates all accounts and credentials. Claude does not create accounts or handle credential values.
- All credentials are spike-only and are deleted at the end.
- The Worker Runtime receives **no** DB credentials, **no** Temporal credentials and **no** API credentials.

---

## 9. Risks and rollback

| Risk | Impact | Mitigation |
|---|---|---|
| Local proof is read as production readiness | False confidence | Every result carries its classification. Production readiness is always reported as "not concluded". |
| Hobby use does not qualify as personal / non-commercial | Terms violation | Owner confirms Q1 before E1, E8-F and E9. Otherwise these are skipped and the local plan is unaffected. |
| A free tier pauses mid-test | Incomplete results | Record Inconclusive. Never upgrade. |
| A sign-up asks for a card or starts a trial | Accidental billing | Stop immediately and decline. Mark the test Blocked — Paid Service Required. |
| Exposing the local Temporal dev server to reach it from Vercel | Unauthenticated public endpoint | **Not allowed.** |
| ADR-021 protocol open points (keys, expiry, schema location) | Prototype choices could be mistaken for decisions | Record every prototype choice as a finding for owner approval; do not treat it as decided. |
| Spike code becomes de facto design | Undecided architecture slips in. Higher risk now that spike code lives on `main` (Q4 revised). | Spike code stays in labelled, self-contained folders, outside any application build. Every prototype choice is recorded as a finding for owner approval. |
| Credentials leak in logs | Exposure | Check logs; delete or rotate immediately. |
| Rancher Desktop + Testcontainers does not work on this machine | Database-dependent experiments cannot run | S0 runs first. On failure, record the error, mark dependent experiments Blocked by S0, and ask the owner. No paid runtime is substituted. |

**Cleanup:**
1. Delete the Vercel spike project and the Neon spike project, if they were created.
2. Delete the local env files and the Temporal DB file.
3. Remove or archive the spike folders on `main` through a normal change (no spike branch exists under the revised Q4).

---

## 10. Questions to decide before execution

| # | Question | Status (P3-I / P3-K) | Blocks |
|---|---|---|---|
| Q1 | Does this spike qualify as personal / non-commercial use under the Vercel Hobby terms? | **Decided with a condition:** Hobby tests are limited to personal, non-commercial experimentation, subject to the terms. If the project use does not qualify, E1, E8-F and E9 are marked **Blocked**. | E1, E8-F, E9 |
| Q2 | Production hosting under $0 and no VPS | **Open.** Production deployment feasibility is unresolved. Temporal stays the preferred engine for now. | Production planning, not the local spike |
| Q3 | Worker Runtime isolation model | **Decided:** Worker Runtime outside Temporal (ADR-021) | — |
| Q4 | Spike code location | **Decided, revised by the owner 2026-11-30:** spike code lives on `main` in labelled, self-contained folders, with no separate spike branches. Replaces the P3-I decision (temporary branch, never merged into `main`). | — |
| Q5 | Local container runtime for Testcontainers PostgreSQL, with a licence that fits $0 | **Resolved (P3-K):** Rancher Desktop with dockerd (moby) (§7.1). Runtime installed and verified on the owner's machine. Testcontainers compatibility and PostgreSQL smoke test S0 **Locally Verified** (two passing runs, §7.1). | — (S0 passed) |
| Q6 | Database driver pattern for E9 | **Open** | E9 |
| Q7 | Test approval timeout for E6 | **Decided:** **2 minutes**, for the spike only | — |
| Q8 | Worker code pinning | **Decided:** mandatory for future production deployment. Local validation (E7b/C19) is separate and may be Inconclusive. | — |
| Q9 | Product positioning | **Decided:** the product must not claim to be self-hosted under the proposed managed-service architecture. README, PRODUCT_VISION, MODULE_BOUNDARIES and CLAUDE.md were updated (commit 1e0e540). | — |
| Q10 | Temporal UI exposure | **Decided:** local/private only, never publicly exposed (ADR-017, reaffirmed) | — |

### Readiness for local execution
- **All planning questions for the local spike are answered.** Q3, Q4, Q5 and Q7 are decided.
- **Before execution, the owner must:**
  1. ~~install and configure Rancher Desktop (dockerd/moby)~~ — done;
  2. ~~run the runtime verification commands~~ — done (`docker info`, `docker ps`, Docker API connection);
  3. ~~S0 must pass (§7.1)~~ — done, Locally Verified (two consecutive passing runs).
- **No longer blocked by S0** (S0 passed; these experiments have **not** been run, and each still needs its own other prerequisites, such as the Temporal CLI):
  - E2-L, E3-L, E4, E5a, E5b, E6, E7a, E7b and E8-L;
  - C13 and C27, through the ADR-021 prototype.
- **Parts that do not need the local database** (for example Temporal-only checks in E2-L and E3-L) can start once the Temporal CLI is installed.
- **Ready only if Q1's condition holds (and Q6 for E9):** E1, E8-F and E9. Otherwise they are Blocked.
- **Never ready at $0:** every item marked Blocked — Paid Service Required.

---

## 11. Sources (checked 2026-11-30)

**Budget and free tiers**
- https://vercel.com/docs/plans/hobby
- https://vercel.com/docs/plans
- https://vercel.com/docs/limits
- https://vercel.com/legal/terms
- https://vercel.com/docs/functions/configuring-functions/duration
- https://vercel.com/docs/daemons/limits
- https://vercel.com/docs/workflows/pricing
- https://neon.com/pricing
- https://neon.com/docs/introduction/plans
- https://render.com/docs/free
- https://render.com/pricing
- https://docs.fly.io/about/free-plan
- https://docs.fly.io/about/pricing

**Local container runtime (Rancher Desktop, Testcontainers)**
- https://rancherdesktop.io/
- https://github.com/rancher-sandbox/rancher-desktop
- https://docs.rancherdesktop.io/getting-started/installation/
- https://docs.rancherdesktop.io/ui/preferences/container-engine/general
- https://docs.rancherdesktop.io/ui/preferences/kubernetes
- https://docs.rancherdesktop.io/how-to-guides/using-testcontainers/
- https://docs.rancherdesktop.io/references/bundled-utilities/
- https://docs.rancherdesktop.io/faq/
- https://docs.rancherdesktop.io/troubleshooting-tips/
- https://node.testcontainers.org/supported-container-runtimes/
- https://node.testcontainers.org/configuration/
- https://github.com/testcontainers/testcontainers-node/blob/main/packages/testcontainers/src/container-runtime/strategies/npipe-socket-strategy.ts
- https://github.com/rancher-sandbox/rancher-desktop/issues/4457 (community issue, not official docs)

**Local Temporal**
- https://docs.temporal.io/cli/server
- https://docs.temporal.io/self-hosted-guide/security
- https://docs.temporal.io/develop/typescript/testing-suite
- https://typescript.temporal.io/api/classes/testing.TestWorkflowEnvironment

**Everything else** is in `docs/VERCEL_FIRST_ARCHITECTURE_EVALUATION.md` §12.

---

## 12. Deliverable of the spike

A results report, written after the spike and not part of this task, containing:
- the C1–C27 table with classification, final status (Locally Verified / Free-Tier Verified / Fail / Inconclusive / Blocked — Paid Service Required) and evidence;
- the list of blocked capabilities, still open;
- a **local design** Go / No-go, with production readiness explicitly "not concluded";
- input for the owner's decisions, especially Q2 and Q3.
