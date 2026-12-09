
# ForgeOps - Data Architecture

## 1. Database Strategy

ForgeOps uses PostgreSQL as its primary application database.

The MVP uses a single PostgreSQL database with
logical data ownership per business module.

## 2. Data Ownership

### Identity Module
- workspaces (ADR-027: the isolation boundary; every user belongs to exactly one)
- users (`users_email_normalized_check`: emails are stored trimmed and lower-cased, ADR-026 §2.1; `workspace_id` foreign key)
- sessions
- user_invitations (ADR-026 §2: token hash only; status derived from `accepted_at`, `revoked_at` and `expires_at`, never stored; at most one open invitation per workspace and email, ADR-027)

Workspace scoping (ADR-027): `projects`, `workflows`, `executions`, `approval_requests` and `audit_events` (nullable for platform events) store `workspace_id` as a plain identifier (no cross-module foreign key, ADR-003). Child tables are reached through their parent. Notifications are scoped by recipient.

### Workflow Module
- workflows
- workflow_versions

### Execution Module
- executions
- execution_logs

### Audit Module
- audit_events

### Approvals Module
- Approval records (table names and field schema
  not yet decided)

The Approvals module owns approval information such as
the approval decision, the approver's identity and the
rejection reason (ADR-002, ADR-007). The approver is
referenced by identifier, not by a cross-module
foreign key (ADR-003).

## 3. Data Ownership Rules

- Each module owns its tables and business rules.
- Modules must not directly query another module's tables.
- Cross-module communication must use public interfaces.
- Database access must remain inside the owning module.
- No foreign keys between tables owned by different
  modules. Foreign keys inside one module are allowed (ADR-003).
- Cross-module references use stored identifiers,
  immutable snapshots and module public interfaces (ADR-003).

## 4. Workflow Versioning

- Workflow definitions must be versioned.
- The server assigns version numbers; they are not
  client-authored JSON data (ADR-005).
- Published versions must be immutable.
- Draft versions cannot be executed. Starting an execution
  pins an explicit published workflow version ID (ADR-005).
- Each execution must reference the exact workflow version used.
- Updating a workflow must not change historical executions.
- When an execution starts, an immutable, secret-free
  snapshot of the published workflow version is passed
  as the Temporal workflow input (ADR-004).

### Secrets in workflow data

- Raw secrets must never be stored in workflow
  snapshots, Temporal payloads or history, or
  execution logs (ADR-004, ADR-011).
- Secret storage and resolution are not part of the
  MVP. Initial allowlisted activities do not require
  credentials (ADR-011).

## 5. Execution Data

Execution records store:
- Workflow reference
- Workflow version reference
- Triggering user
- Temporal workflow ID
- Execution status
- Start and completion timestamps

## 6. Audit Data

Audit records capture important security and
administrative actions.

Audit history is append-only from the application perspective.

Approval outcomes are recorded in the Audit module (ADR-007):
- Approval
- Rejection, including the rejection reason
- Approval timeout

The Approvals module owns the approval decision itself.
The Audit module owns the append-only audit record of it.

## 7. Temporal Persistence

Temporal owns its internal persistence data.

ForgeOps must not directly query or modify
Temporal's internal database tables.

## 8. Execution Log Storage

MVP:
- Store bounded execution logs in PostgreSQL.
- Enforce log size limits.
- Keep storage implementation replaceable.

Future:
- Support file or object storage for large logs.
