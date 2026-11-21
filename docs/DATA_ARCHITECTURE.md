
# ForgeOps - Data Architecture

## 1. Database Strategy

ForgeOps uses PostgreSQL as its primary application database.

The MVP uses a single PostgreSQL database with
logical data ownership per business module.

## 2. Data Ownership

### Identity Module
- users
- sessions

### Workflow Module
- workflows
- workflow_versions

### Execution Module
- executions
- execution_logs

### Audit Module
- audit_events

## 3. Data Ownership Rules

- Each module owns its tables and business rules.
- Modules must not directly query another module's tables.
- Cross-module communication must use public interfaces.
- Database access must remain inside the owning module.

## 4. Workflow Versioning

- Workflow definitions must be versioned.
- Published versions must be immutable.
- Each execution must reference the exact workflow version used.
- Updating a workflow must not change historical executions.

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
