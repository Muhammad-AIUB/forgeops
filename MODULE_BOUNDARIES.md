
# ForgeOps - Module Boundaries

## 1. Identity Module

Responsibilities:
- User authentication
- Authorization
- Session management
- Access control

Owns:
- Workspaces (ADR-027)
- Users
- Sessions
- Invitations (ADR-026)
- Authentication records

Workspaces (ADR-027): every user belongs to one workspace. Other modules
store `workspace_id` on their rows and filter by the caller's workspace.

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

## 5a. Projects Module (ADR-022)

Responsibilities:
- Projects and their descriptive repository metadata
- Project archive and restore

Owns:
- Projects

Rules:
- Repository metadata is descriptive only; no external
  integration is configured in the MVP.
- Workflows reference a project by stored identifier
  (no cross-module foreign key, ADR-003).

## 5b. Notifications Module (ADR-022)

Responsibilities:
- Per-user in-app notifications and read state

Owns:
- Notifications

Rules:
- Other modules publish through its public interface.
- In-app only; no email, SMS or paid delivery channel.

## 6. Worker Runtime

Worker Runtime is a separate application process,
not a business domain module.

Responsibilities:
- Executing allowlisted activities on request from
  the Control Plane Worker
- Returning activity results over the dispatch channel
- Handling activity-level failures

The Worker Runtime is an untrusted executor that runs
outside Temporal (ADR-021). It does not directly access
internal module repositories.

Boundaries:
- No ForgeOps database access and no database
  credentials (ADR-001, ADR-021).
- No Temporal access and no Temporal credentials (ADR-021).
- No ForgeOps API credentials. It cannot signal or
  approve workflows, and it cannot change execution
  state (ADR-021).
- Results return to the Control Plane Worker in the
  response to a signed, one-time job. The Control Plane
  Worker validates them and records them through the
  Execution module's public interface (ADR-021).
- Executes only allowlisted, credential-free activities
  (ADR-004, ADR-011).
- Arbitrary shell command execution is prohibited
  (WORKER_SECURITY_MODEL.md, WORKFLOW_DEFINITION.md).

### 6.1 Control Plane Worker

The Control Plane Worker is a trusted application process
running the same codebase as the API. It is not a business
module (ADR-002, ADR-021).

Responsibilities:
- Running the Temporal workflow interpreter (ADR-004)
- Dispatching signed jobs to the Worker Runtime
- Validating results against the activity's result schema
- Recording results through the Execution module's
  public interface, idempotently by
  `executionId + stepId + attempt` (ADR-001)

It accesses the database only through module interfaces.
It never executes arbitrary user-supplied shell commands.
Among business modules, only the Execution module
communicates with Temporal; its Temporal adapter runs in
the API and in the Control Plane Worker.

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
- Separate Control Plane Worker and Worker Runtime
  processes (ADR-021).
- PostgreSQL for ForgeOps application data.
- Temporal for durable workflow orchestration.
- No microservices in the initial MVP.
- Multi-user MVP with Owner and Operator roles (ADR-009).
- Deployment model under review; ForgeOps does not
  claim to be self-hosted under the proposed
  managed-service architecture (see README
  "Deployment model").
- AI is not an unrestricted execution controller.
