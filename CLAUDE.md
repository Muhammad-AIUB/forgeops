# ForgeOps — Claude Instructions

## Language

- Write every reply to the project owner in **Bangla (বাংলা)**. Keep technical terms (framework names, commands, file names, code) in English.
- Code, code comments, commit messages and project documentation stay in English unless the owner asks otherwise.

## Project

ForgeOps is an engineering workflow orchestration platform. It coordinates engineering operations across repositories and tools. It is **not** a GitHub Actions clone, and it does **not** claim to be self-hosted.

Core design (see `README.md`, `MODULE_BOUNDARIES.md`, `docs/` and the ADRs in `docs/adr/`):

- Modular Monolith API with five business modules: Identity, Workflow, Execution, Approvals, Audit (ADR-002)
- Temporal for durable workflow orchestration (the preferred engine for now)
- Two worker processes (ADR-021, which amends ADR-001, ADR-002 and ADR-004):
  - **Control Plane Worker** (trusted): runs the Temporal workflow interpreter, dispatches signed jobs, validates results and records them through the Execution module.
  - **Worker Runtime** (untrusted): runs outside Temporal; executes only allowlisted, credential-free activities.
- PostgreSQL for application data (each module owns its own tables)
- Versioned, immutable workflow definitions
- Execution state machine, retries and failure recovery
- Human approval for sensitive operations
- Audit logging and observability

Deployment architecture is **under review**:

- Accepted ADRs 013, 015 and 016 and `DEPLOYMENT_ARCHITECTURE.md` still describe a single-server Docker Compose deployment with Caddy. Do not treat that as the current or mandatory target.
- The owner's current proposed direction:
  - frontend and API on Vercel, plus managed services;
  - **no VPS**;
  - **absolute infrastructure budget of $0**.
- Production deployment feasibility is unresolved. Do not propose paid services, and do not present any deployment design as decided until the owner approves an ADR.
- Background: `docs/VERCEL_FIRST_ARCHITECTURE_EVALUATION.md`, `docs/VERCEL_FIRST_SPIKE_PLAN.md`, and README "Deployment model".

Read the relevant docs before you change or propose anything in their area.

## Roles and decisions

- The owner is the project owner and makes the final engineering decisions. Claude acts as architecture and implementation assistant.
- Explain **why** a technology or design is chosen, not only how to use it. Explain concepts clearly, step by step.
- Evaluate existing decisions critically, but **never change an architectural decision without the owner's approval**. List decisions that need approval at the end of your reply.
- Do only what was asked. Do not install dependencies, generate the application structure or change existing files unless the task asks for it.
- When the owner asks you to stop and wait for approval, stop.

## Constraints

- Prefer TypeScript where practical.
- No microservices in the MVP; no Kubernetes in the MVP.
- Do not add infrastructure (Redis, message brokers, etc.) without a concrete requirement.
- Do not adopt a technology just because it is popular; prefer well-supported, maintainable options suitable for a solo developer.
- Do not rebuild what an existing tool already provides without a clear reason.
- Workers never access module repositories or the database directly; modules never query another module's tables. The Control Plane Worker reaches data only through module interfaces.
- The Worker Runtime holds **no Temporal, database or API credentials**. It cannot signal or approve workflows, and it cannot change execution state directly; its results are validated by the Control Plane Worker and recorded only through the Execution module (ADR-021).
- Never merge the Control Plane Worker and the Worker Runtime without an explicit security analysis.
- Workers never run arbitrary user-provided shell commands; activities are allowlisted.
- Secrets never appear in logs, API responses or Temporal workflow history.
- The Temporal UI stays local or private and is never publicly exposed (ADR-017).

## Task report (required on every response)

End **every** response with the task report below, filled in Bangla. Keep each field short. Write "নেই" (none) or "প্রযোজ্য নয়" (not applicable) for fields that do not apply. Never claim a test passed unless you ran it and saw the result.

```
TASK REPORT

Task:
Status: Completed / Blocked

Files Created:
Files Modified:

What Changed:
Why It Changed:

Tests Executed:
Test Results:

Architecture Impact:
Known Limitations:

Documentation Updated:
Git Commit Recommendation:

Next Recommended Task:
```
