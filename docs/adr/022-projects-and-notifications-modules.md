# ADR-022: Projects and Notifications Modules

- **Status:** Accepted (approved by the owner, 2026-11-30)
- **Date recorded:** 2026-11-30
- **Decisions covered:** P4-A
- **Scope:** MVP
- **Amends:** [ADR-002](002-mvp-business-modules.md) — adds two business modules. The five original modules are unchanged.

## Context

ADR-002 fixed the MVP business modules at Identity, Workflow, Execution, Approvals and Audit, and states that any other module requires a new ADR. It explicitly did not adopt the README's "Projects" module.

The product implementation brief (2026-11-30) requires:

- **Projects & Repositories** (Feature 04): group workflows under projects, keep repository metadata, show project activity and related executions.
- **Notifications** (Feature 12): in-app notifications for execution completion and failure, approval requests and decisions, and system health events.

Neither fits an existing module without mixing responsibilities: projects are not workflow definitions, and notifications are not audit records (audit is append-only evidence; notifications are mutable per-user read state).

## Decision

Add two business modules:

1. **Projects** — owns projects and their repository metadata.
   - A project has a name, a unique slug, a description, an archived flag and optional repository metadata (provider label, URL, default branch).
   - Repository metadata is **descriptive only**. No external integration (for example GitHub) is configured in the MVP. The UI shows an honest "not connected" state and never a fake connected status.
   - Workflows reference a project by **stored identifier** (`projectId` on the workflow, owned by the Workflow module). There is **no cross-module foreign key** (ADR-003). The Workflow module validates the reference through the Projects public interface when it is written.
2. **Notifications** — owns per-user, in-app notifications and their read state.
   - Other modules publish notification requests through the Notifications public interface. Notifications never reads another module's tables.
   - In-app only. **No email, SMS or other paid delivery channel.** A notification is "delivered" only in the sense that it is stored and visible in the app.

Module dependency directions added:

- Workflow → Projects (validate `projectId`).
- Execution → Notifications, Approvals → Notifications (publish events).
- Projects and Notifications depend on Identity only for the authenticated actor.

## Alternatives Considered

- **Project as a field inside the Workflow module.** Not chosen: projects have their own lifecycle (archive), metadata and screens.
- **Notifications derived from the audit log.** Not chosen: audit is append-only and not per-user; read state would require mutating or shadowing audit data.
- **Defer both features.** Not chosen by the owner.

## Consequences

- Seven business modules in the MVP: Identity, Workflow, Execution, Approvals, Audit, Projects, Notifications.
- ADR-003 (no cross-module foreign keys) applies to both new modules.
- Projects and Notifications own their own tables and Drizzle schemas (ADR-014).
- RBAC: project create, update and archive are Owner-only (`project:manage`); all authenticated users may read projects. Every user reads only their own notifications.

## Related Decisions

- ADR-002 (D2) — amended: module list extended.
- ADR-003 (F7) — no cross-module foreign keys.
- ADR-009 (F4) — roles.
- ADR-014 (D5) — Drizzle schemas per module.
