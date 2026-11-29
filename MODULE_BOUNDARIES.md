
# ForgeOps - Module Boundaries

## 1. Identity Module

Responsibilities:
- User authentication
- Authorization
- Session management
- Access control

Owns:
- Users
- Sessions
- Authentication records

Roles (ADR-009):
- The MVP is multi-user with two roles: Owner and Operator.
- Owner: workflow:create, workflow:edit, workflow:read,
  execution:start, execution:read, execution:cancel,
  execution:approve, audit:read.
- Operator: workflow:read, execution:start, execution:read.
- The permission table is defined in SECURITY_DESIGN.md §3.

## 2. Workflow Module

Responsibilities:
- Workflow definitions
- Workflow validation
- Workflow versioning
- Workflow configuration

Owns:
- Workflow definitions
- Workflow versions

Rules:
- The server assigns workflow version numbers; the
  version is not client-authored JSON data (ADR-005).
- Published versions are immutable (ADR-005).
- Steps run sequentially in array order; MVP definitions
  have no `dependsOn` (ADR-006).
- Validation rejects any step that would weaken the
  Activity Registry's minimum approval requirement (ADR-008).

## 3. Execution Module

Responsibilities:
- Starting workflow executions
- Managing execution metadata
- Tracking execution status
- Workflow cancellation
- Managing execution policies
- Exposing execution history and logs

Owns:
- Execution records
- Execution metadata
- Execution log references

Orchestration is delegated to Temporal.

Starting an execution pins an explicit published
workflow version ID. Draft versions cannot be
executed (ADR-005).

## 4. Audit Module

Responsibilities:
- Recording important user actions
- Recording security events
- Maintaining audit history
- Tracking administrative operations

Owns:
- Audit records

Audit records are append-only from the application's perspective.

## 5. Approvals Module

Responsibilities:
- Recording approval decisions
- Enforcing the self-approval prohibition
- Calling the Execution module through its
  public interface to pass on approval decisions

Owns:
- Approval records

Approval rules (ADR-009):
- Only users with `execution:approve` (Owner) may
  approve or reject. Operators cannot.
- The initiator of a sensitive approval-required
  execution cannot approve it.
- An execution started by an Owner must be approved
  by a different Owner.

Approvals does not signal Temporal directly.
The Execution module signals Temporal (ADR-002, ADR-007).

## 6. Worker Runtime

Worker Runtime is a separate application process,
not a business domain module.

Responsibilities:
- Executing registered workflow activities
- Running approved tasks
- Reporting task results
- Handling activity-level failures

Workers communicate with Temporal and do not
directly access internal module repositories.

Boundaries:
- No direct access to the ForgeOps database (ADR-001).
- Results return through the Control Plane Task Queue.
  An API-side activity records them through the
  Execution module's public interface (ADR-001).
- Executes only allowlisted, credential-free activities
  (ADR-004, ADR-011).
- Arbitrary shell command execution is prohibited
  (WORKER_SECURITY_MODEL.md, WORKFLOW_DEFINITION.md).

The Worker Runtime talks to Temporal as a separate
process. Among business modules, only the Execution
module communicates with Temporal.

## 7. Data Ownership Rules

- Each module owns its business data.
- Modules must not directly query another
  module's internal repositories.
- Cross-module communication happens through
  explicit public interfaces or contracts.
- Required historical data may be stored as
  snapshots when appropriate.
- No module keeps a foreign key into another
  module's tables. Cross-module references use
  stored identifiers and public interfaces (ADR-003).

## 8. Architectural Constraints

- Modular Monolith for the API application.
- Separate Worker Runtime process.
- PostgreSQL for ForgeOps application data.
- Temporal for durable workflow orchestration.
- No microservices in the initial MVP.
- Multi-user MVP with Owner and Operator roles (ADR-009).
- Self-hosted deployment initially.
- AI is not an unrestricted execution controller.
