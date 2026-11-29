# ForgeOps - Product Vision

## 1. What is ForgeOps?

ForgeOps is an engineering workflow
orchestration platform. Its primary purpose is to
define, run and govern engineering workflows
reliably.

Engineering operations, such as deployment
management and infrastructure tasks, are use cases
that these workflows can support.

ForgeOps is not a replacement for GitHub Actions.
It works alongside existing tools and adds
centralized orchestration, visibility and governance.

## 2. Problem Statement

Engineering teams often rely on multiple
disconnected tools and manual processes
to manage software delivery.

This creates operational complexity,
limited visibility, and repetitive work.

ForgeOps aims to reduce this complexity
through centralized and reliable automation.

## 3. Target Users

- Software Development Teams
- Backend Engineers
- DevOps Engineers
- Small and Medium-sized Engineering Teams

## 4. MVP Scope

The first version will focus on:

- Creating predefined automation workflows.
- Manually triggering workflow execution.
- Executing tasks through background workers.
- Tracking execution status and logs.
- Handling failed executions safely.
- Supporting retry mechanisms.
- Providing a dashboard to inspect workflow runs.
- Multiple users with Owner and Operator roles (ADR-009).
- Creating and managing workflow definitions.
- Server-assigned workflow versions; published
  versions are immutable (ADR-005).
- Each execution is pinned to a specific published
  workflow version (ADR-005).
- Sequential step execution in array order (ADR-006).
- An Activity Registry of allowlisted activities with
  minimum approval requirements (ADR-004, ADR-008).
- Human approval for sensitive executions, with no
  self-approval (ADR-007, ADR-009).
- Execution status and history, and audit records.

## 5. Deployment Model

The deployment model is under review.

- Accepted ADRs (013, 015, 016) describe a single
  self-managed server.
- The project owner's current direction is Vercel
  plus managed services, with no VPS and a $0
  budget.
- Production deployment feasibility is unresolved
  (see README "Deployment model").
- ForgeOps does not claim to be self-hosted under
  the proposed managed-service architecture.

The MVP is multi-user, with Owner and
Operator roles (ADR-009).

The architecture will maintain clear module
boundaries and consider future multi-organization
support without implementing full multi-tenancy
in the initial version.

## 6. Human-in-the-Loop Automation

ForgeOps will follow a risk-based approval model.

- Low-risk operations can execute automatically.
- Sensitive operations may require human approval.
- Destructive and critical operations must require
  explicit authorization.
- The Activity Registry defines minimum approval
  requirements. Workflow definitions may add approval
  requirements but cannot weaken or override the
  Registry's minimum requirements (ADR-008).

## 7. Out of Scope for MVP

- Fully autonomous AI deployment.
- Kubernetes cluster management.
- Complex visual workflow builder.
- Multi-cloud orchestration.
- Multi-organization functionality.
- Enterprise billing system.
- Advanced approval management.

Future scope (each item needs its own design and,
where it is an architecture change, an ADR):

- Secret management and resolution (ADR-011).
- DAG-based execution, parallel execution and
  conditional branching (ADR-006).
- Git webhook triggers.
- Isolated execution environments for arbitrary
  build and test workloads.
- AI assistance, including AI-assisted workflow
  creation and management.
- Prometheus, Grafana, Loki and OpenTelemetry (ADR-019).
- Public read-only demo.
- Additional modules and integrations, such as
  Organizations, Projects, Deployments, Integrations
  and AI Gateway (ADR-002).

## 8. Product Principles

- Security by design.
- Human-controlled automation.
- Risk-based execution approval.
- Modular and maintainable architecture.
- Reliable workflow execution.
- AI as an assistant, not an unrestricted controller.