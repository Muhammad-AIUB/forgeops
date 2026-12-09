<div align="center">
  <img src="docs/assets/forgeops-hero-concept.png" alt="ForgeOps concept banner" width="100%" />
  <h1>ForgeOps</h1>
  <p><strong>A platform for reliable engineering workflow automation.</strong></p>
  <p>Define, execute, observe, and govern operational workflows from one developer-focused control plane.</p>
  <p>
    <img alt="Project status" src="https://img.shields.io/badge/status-early%20planning-orange" />
    <img alt="Architecture" src="https://img.shields.io/badge/architecture-modular%20monolith-blue" />
    <img alt="Backend" src="https://img.shields.io/badge/backend-TypeScript%20%7C%20NestJS%2011-3178C6" />
    <img alt="Deployment model" src="https://img.shields.io/badge/deployment-under%20review-64748b" />
  </p>
  <p><em>Concept visuals are illustrative; they are not screenshots of a running product.</em></p>
</div>

---

## The idea

Engineering teams often manage deployments, scheduled jobs, infrastructure checks, incident response, and operational runbooks across several disconnected tools. The work is repetitive, execution history can be fragmented, and high-impact actions need clear safeguards.

**ForgeOps is being designed to bring those workflows under one auditable system.** Teams will be able to define repeatable workflows, run them through durable workers, inspect every execution, and require human approval before sensitive actions.

ForgeOps is an engineering workflow orchestration platform, not a GitHub Actions clone and not just an AI chat interface. Its core value is reliable workflow execution, integration boundaries, observability, and operational control. AI is an optional assistant within those guardrails, planned for a later stage.

## What ForgeOps is intended to do

The long-term product vision is below. The [MVP scope](#mvp-scope) section says which parts the first release covers.

- **Orchestrate engineering workflows** — trigger workflows from events, schedules, or manual requests.
- **Coordinate deployment tasks** — connect source control, build steps, container tooling, deployment targets, and post-deployment checks.
- **Make operations observable** — provide execution history, status, logs, failure context, and audit events.
- **Support controlled automation** — require human approval for sensitive operations, with approval rules that workflow authors cannot weaken.
- **Integrate with existing tools** — connect Git providers, container infrastructure, databases, and monitoring systems through explicit adapters.
- **Add AI assistance responsibly** — summarize incidents, search operational runbooks, and suggest next steps without giving an LLM unrestricted access to production systems.

> **Project status:** ForgeOps is at the early planning and architecture stage. The capabilities above describe the intended product and roadmap; they should not be interpreted as already implemented or production-ready.

## Why this project?

The goal is to explore real software-engineering problems beyond basic CRUD screens:

- durable execution and workflow state;
- retries, timeouts, idempotency, and failure recovery;
- clear module boundaries and dependency rules;
- least-privilege access and keeping secrets out of logs, API responses, and workflow history;
- human-in-the-loop approvals and auditability;
- worker isolation, horizontal scaling, and observability;
- safe integration of AI into deterministic systems.

These are the engineering concerns the project intends to demonstrate as implementation progresses.

## MVP scope

The first release is deliberately small. It is defined by the accepted [Architecture Decision Records](docs/adr/README.md).

**In the MVP**

- A modular monolith API with five business modules: **Identity, Workflow, Execution, Approvals, Audit**.
- A trusted **Control Plane Worker** process that runs the Temporal workflow interpreter.
- A separate, untrusted **Worker Runtime** process that runs only allowlisted, credential-free activities. It has no Temporal, database or API credentials.
- Versioned, immutable workflow definitions. The server assigns version numbers, and each execution is pinned to one published version.
- Sequential steps, run in the order they appear in the definition.
- Durable execution through a generic Temporal workflow interpreter, with retries, timeouts, and failure recovery.
- Human approval for sensitive steps, with **Owner** and **Operator** roles and no self-approval.
- Audit records for privileged actions, approvals, rejections, and approval timeouts.
- Local email and password login with server-side sessions. Individuals sign up and get their own private workspace; teams join an Owner's workspace by invitation. Data is isolated per workspace ([ADR-027](docs/adr/027-workspaces-and-self-service-signup.md)).
- Structured logs, health checks, and a private Temporal UI for diagnosis.
- Deployment model: **under review** (see [Deployment model](#deployment-model-under-review)).

**Not in the MVP** (future scope; each needs its own design and approval)

- Secret storage and resolution, and any activity that needs credentials.
- Additional modules such as Organizations, Projects, Deployments, Integrations, and AI Gateway.
- Git webhook triggers, because webhook signature verification needs a secure signing-secret mechanism (see [Secrets in the MVP](#secrets-in-the-mvp)).
- Isolated execution of arbitrary build or test workloads, which requires a separate security design.
- Step dependency graphs (DAGs).
- Prometheus, Grafana, Loki, and OpenTelemetry.
- The public read-only demo and AI assistance.

## Proposed architecture

ForgeOps is planned around a **Modular Monolith Control Plane with a separate Worker Runtime**.

- The **Control Plane** is trusted and has two processes from the same NestJS codebase:
  - The **API** contains the five MVP business modules. Each module owns its own tables and exposes a public interface. Modules never query another module's tables, and there are no foreign keys between tables owned by different modules. The API acts as a Temporal client: it starts executions, and Execution sends approval signals.
  - The **Control Plane Worker** runs the Temporal workflow interpreter. It dispatches each step to the Worker Runtime as a signed, one-time job, then validates the returned result and records it through the Execution module's public interface.
- The **Worker Runtime** is a **separate, untrusted process, not a business module**, and runs **outside Temporal** ([ADR-021](docs/adr/021-worker-runtime-outside-temporal.md)):
  - It executes only allowlisted, credential-free activities from the Activity Registry.
  - It has no Temporal, database or API credentials.
  - It cannot signal or approve workflows, and cannot change execution state.
  - It returns each result in the response to the job request; the control plane has no endpoint that accepts results.
- **Temporal** provides durable workflow orchestration. A generic workflow interpreter runs each execution from an immutable, secret-free snapshot of the published workflow definition. Among business modules, only Execution talks to Temporal.
- **PostgreSQL** stores application data. The accepted ADR-015 places ForgeOps and Temporal in one PostgreSQL container with separate logical databases and users. This is under review (see [Deployment model](#deployment-model-under-review)).
- **Caddy** is the single public entry point under the accepted ADR-013 and ADR-016; this is also under review. The Temporal UI is never publicly exposed (ADR-017).
- External systems will be accessed through adapters rather than letting business modules depend directly on vendor-specific implementations.

![ForgeOps proposed system architecture](docs/assets/architecture-overview.svg)

*Figure: early concept of the architecture. This is a design target, not a running deployment. The figure predates the accepted ADRs and still shows modules outside the MVP and encrypted credential storage; where it differs from this README or the ADRs, the ADRs apply.*

### Why a Modular Monolith first?

A modular monolith keeps the initial system straightforward to build, test, and deploy while enforcing boundaries between business capabilities. It avoids the operational overhead of many networked services before the product has proven which parts need independent scaling.

If a module later needs independent scaling or release cycles, it can be extracted into a service using the boundaries and interfaces established from the beginning. The plan is **not** to split everything into microservices prematurely.

The Control Plane Worker and the Worker Runtime run as their own processes from the start. Workflow interpretation needs a long-running process, and activity execution must be isolated from every credential the control plane holds.

### Planned workflow lifecycle

![ForgeOps planned workflow lifecycle](docs/assets/workflow-run-lifecycle.svg)

*Figure: early concept of the workflow lifecycle. It labels a rejected approval as "run not started"; under the accepted ADRs, a rejected approval ends the execution as `FAILED` and no later steps run.*

## MVP modules

| Module | Responsibility |
|---|---|
| Identity | Users, Owner and Operator roles, authentication, and sessions |
| Workflow | Workflow definitions and server-assigned, immutable published versions |
| Execution | Execution state, starting runs on a pinned workflow version, and all communication with Temporal |
| Approvals | Recording approval decisions for sensitive steps and passing them to Execution |
| Audit | Append-oriented records of privileged actions and execution events |
| Projects | Projects and descriptive repository metadata ([ADR-022](docs/adr/022-projects-and-notifications-modules.md)) |
| Notifications | Per-user in-app notifications ([ADR-022](docs/adr/022-projects-and-notifications-modules.md)) |

**Processes that are not business modules:**

- **Control Plane Worker** (trusted): runs the Temporal interpreter, dispatches signed jobs, validates results and records them through Execution.
- **Worker Runtime** (untrusted): runs only allowlisted, credential-free activities sent by the Control Plane Worker. It has no Temporal, database or API access ([ADR-021](docs/adr/021-worker-runtime-outside-temporal.md)).

Modules communicate through explicit public interfaces. A module never reaches into another module's repositories or tables. A shared PostgreSQL instance does **not** mean shared ownership of every table. ADR-022 added Projects and Notifications to the original five modules; any further module requires a new ADR.

## Users, roles, and approvals

The MVP is **multi-user**, with two roles:

- **Owner** — creates, edits, and reads workflows, starts and cancels executions, reads execution status and history, approves sensitive executions, and reads audit records.
- **Operator** — reads workflows, starts executions, and reads execution status and history.

Approval rules in the MVP:

- The **Activity Registry** sets the minimum approval requirement for each activity. A workflow step may add approval requirements but can never weaken them.
- A user **cannot approve their own** sensitive, approval-required execution. Approval needs a second eligible user.
- A **rejected** approval ends the execution as `FAILED`; no later steps run, and the rejection reason is audited.
- An approval that is not given in time ends the execution as `TIMED_OUT`, and an audit event is recorded.

Approvals records the decision and calls the Execution module, which signals Temporal.

## Secrets in the MVP

Secret storage and resolution are **not** part of the MVP. The first allowlisted activities are chosen so that they need no credentials, and raw secrets are never placed in workflow inputs, Temporal history, or logs. Credentialed activities and secret management (storage, injection, rotation) are future work and require their own design and ADR first.

This is also why Git webhook triggers are future scope: verifying a webhook signature requires a secure signing-secret mechanism, and secret storage and resolution are deferred under [ADR-011](docs/adr/011-defer-secret-storage.md).

## AI integration philosophy

AI assistance is **future scope**, not part of the MVP. When it is added, AI should assist operators, not become an unrestricted production administrator.

Planned capabilities include incident summarization, log interpretation, runbook retrieval, and proposed remediation steps. Any action that changes infrastructure will pass through explicit permissions, allowlisted operations, and approval requirements.

Provider access will be designed behind an adapter layer. Depending on the provider's supported authentication model, a user may connect an officially supported account flow, supply their own API credentials, or use a locally hosted model. A consumer AI subscription will **not** be assumed to include API access, and ForgeOps will not bypass provider authentication or billing rules.

## Public demo experience

The public demo is **future scope**. A recruiter or reviewer should be able to understand the product without creating an account. The intended demo will be read-only and use seeded sample data to show example workflows, execution history, and architecture concepts.

The demo environment will be isolated from real credentials, customer data, and infrastructure execution. It is not available yet.

## Technology stack

The MVP stack below follows the accepted ADRs.

| Area | Technology | Purpose |
|---|---|---|
| Language | TypeScript | Backend, worker, and frontend code |
| Backend | NestJS 11 + Express adapter | Modular Monolith Control Plane API |
| Frontend | React + Vite (single-page application) | Operator dashboard, built to static files served by Caddy |
| ORM | Drizzle ORM | TypeScript table schemas and migrations, per module |
| Database | PostgreSQL | Application data; Temporal uses a separate logical database in the same container |
| Workflow orchestration | Temporal | Durable, long-running workflow execution |
| Authentication | Database-backed sessions, Argon2id password hashing | Revocable sessions with server-side idle (30 min) and absolute (12 h) expiry |
| Reverse proxy | Caddy | Single public entry point with automatic HTTPS |
| Containers | Docker + Docker Compose | Local development and single-server deployment |
| Testing | Vitest, Temporal testing utilities, Testcontainers (PostgreSQL), Playwright | Unit/integration, workflow, real-database, and browser end-to-end tests |

### Observability (phased)

| Phase | Tools |
|---|---|
| MVP | Pino structured JSON logs, health checks, and the Temporal UI (private: localhost or private network via SSH tunnel, never exposed through Caddy) |
| Later phase (not MVP; timing not decided) | Prometheus, Grafana, Loki, OpenTelemetry |

Additional infrastructure (for example, Redis or a separate message broker) will only be introduced when a concrete requirement justifies it.

The rows for frontend hosting, database placement, the reverse proxy and containers come from accepted ADRs (013, 015, 016) written for a single self-managed server. They are **under review** (see below).

## Deployment model (under review)

- **Accepted ADRs still describe** a single-server deployment with Docker Compose, Caddy and one PostgreSQL container (ADR-013, ADR-015, ADR-016). They have not been superseded.
- **Current direction from the project owner:**
  - frontend and API on Vercel, plus managed services;
  - **no VPS**;
  - an **absolute budget of $0**;
  - Temporal remains the preferred orchestration engine for now.
- **Production deployment feasibility is unresolved.** No hosting path has been verified for Temporal and the two worker processes under these constraints. The full architecture cannot be deployed to production for free. The 2026-12-04 feasibility check, with provider evidence and the minimum decision needed, is in [docs/DEPLOYMENT_ARCHITECTURE.md](docs/DEPLOYMENT_ARCHITECTURE.md); deployment steps and variables in [docs/PRODUCTION_DEPLOYMENT.md](docs/PRODUCTION_DEPLOYMENT.md); the Vercel configuration for the web app and the HTTP API (prepared and verified locally, **not deployed**; Temporal and both workers still have no host) in [docs/VERCEL_DEPLOYMENT.md](docs/VERCEL_DEPLOYMENT.md); operations in [docs/PRODUCTION_RUNBOOK.md](docs/PRODUCTION_RUNBOOK.md).
- **Positioning:** ForgeOps does **not** claim to be self-hosted under the proposed managed-service architecture.
- **Temporal UI:** it remains local or private and is never publicly exposed (ADR-017).
- **Background material:**
  - [Vercel-first architecture evaluation](docs/VERCEL_FIRST_ARCHITECTURE_EVALUATION.md);
  - [zero-budget spike plan](docs/VERCEL_FIRST_SPIKE_PLAN.md), a local proof of concept, not production validation.

## Roadmap

| Stage | Outcome | Scope | Status |
|---|---|---|---|
| 1. Product foundation | Product specification, architecture documents, and architecture decision records | Documentation | In progress |
| 2. Backend foundation | NestJS app, module boundaries, Drizzle migrations, health endpoint | MVP | Planned |
| 3. Workflow core | Versioned workflow definitions, generic interpreter, durable runs, retries, and execution history | MVP | Planned |
| 4. First integration | Git webhook trigger and a Docker-based sandbox worker | Future (needs signing-secret handling and an isolation security design) | Planned |
| 5. Safe operations | Multi-user roles, approval gates, self-approval prevention, and audit events | MVP | Planned |
| 6. Public demo | Isolated, read-only demo with seeded workflows and sample execution history | Future | Planned |
| 7. AI assistance | Provider adapters, incident summaries, and runbook retrieval | Future | Planned |
| 8. Production hardening | Secure secret management, isolated execution for build and test workloads, full observability stack, load and recovery tests, and deployment guides | Future | Planned |

## Engineering principles

1. **Human-led development:** architecture and scope are decided deliberately; AI coding tools assist with bounded tasks.
2. **Small, reviewable changes:** each feature should have a defined scope, tests, and a reviewable pull request.
3. **Reliability over happy-path demos:** test retries, duplicate events, worker restarts, and partial failures.
4. **Secure by design:** least privilege, no secrets in logs or workflow history, allowlisted activities only, and auditable privileged actions.
5. **Explicit boundaries:** modules expose public interfaces; internal repositories and implementation details remain private to their owning module.
6. **Document decisions:** important trade-offs are recorded as [Architecture Decision Records](docs/adr/README.md).

## Repository status and getting started

The MVP is implemented as a **local development** setup: the API, Control Plane Worker, Worker Runtime and web app run on one machine with a local Temporal dev server and PostgreSQL in a container. Production hosting is **not** solved (see "Deployment model").

- Setup and startup: [`docs/LOCAL_DEVELOPMENT.md`](docs/LOCAL_DEVELOPMENT.md)
- Implementation plan and progress: [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md), [`docs/IMPLEMENTATION_PROGRESS.md`](docs/IMPLEMENTATION_PROGRESS.md)

The accepted architecture decisions are in [`docs/adr/`](docs/adr/README.md). Some older design documents have not yet been updated to match them; the ADR index lists the known differences, and the ADRs take precedence.

## Contributing and feedback

Feedback on the product scope, workflow model, module boundaries, and architecture trade-offs is welcome. Contribution guidelines and licensing will be added when the repository moves from planning into active implementation.

---

<div align="center">
  <strong>ForgeOps — Make engineering operations repeatable, observable, and controlled.</strong>
  <br />
  <sub>Built with a human-in-control approach to automation.</sub>
</div>
