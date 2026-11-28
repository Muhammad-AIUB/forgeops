# ForgeOps — Claude Instructions

## Language

- Write every reply to the project owner in **Bangla (বাংলা)**. Keep technical terms (framework names, commands, file names, code) in English.
- Code, code comments, commit messages and project documentation stay in English unless the owner asks otherwise.

## Project

ForgeOps is a self-hosted engineering workflow orchestration platform. It coordinates engineering operations across repositories, tools and self-hosted infrastructure. It is **not** a GitHub Actions clone.

Core design (see `README.md`, `MODULE_BOUNDARIES.md`, `DEPLOYMENT_ARCHITECTURE.md` and `docs/`):

- Modular Monolith API + a separate Worker process
- Temporal for durable workflow orchestration
- PostgreSQL for application data (each module owns its own tables)
- Versioned, immutable workflow definitions
- Execution state machine, retries and failure recovery
- Human approval for sensitive operations
- Audit logging and observability
- Docker Compose, single-server deployment for the MVP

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
- Workers never access module repositories or the database directly; modules never query another module's tables.
- Workers never run arbitrary user-provided shell commands; activities are allowlisted.
- Secrets never appear in logs, API responses or Temporal workflow history.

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
