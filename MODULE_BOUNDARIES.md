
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

## 2. Workflow Module

Responsibilities:
- Workflow definitions
- Workflow validation
- Workflow versioning
- Workflow configuration

Owns:
- Workflow definitions
- Workflow versions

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

## 4. Audit Module

Responsibilities:
- Recording important user actions
- Recording security events
- Maintaining audit history
- Tracking administrative operations

Owns:
- Audit records

Audit records are append-only from the application's perspective.

## 5. Worker Runtime

Worker Runtime is a separate application process,
not a business domain module.

Responsibilities:
- Executing registered workflow activities
- Running approved tasks
- Reporting task results
- Handling activity-level failures

Workers communicate with Temporal and do not
directly access internal module repositories.

## 6. Data Ownership Rules

- Each module owns its business data.
- Modules must not directly query another
  module's internal repositories.
- Cross-module communication happens through
  explicit public interfaces or contracts.
- Required historical data may be stored as
  snapshots when appropriate.

## 7. Architectural Constraints

- Modular Monolith for the API application.
- Separate Worker Runtime process.
- PostgreSQL for ForgeOps application data.
- Temporal for durable workflow orchestration.
- No microservices in the initial MVP.
- Single-user self-hosted deployment initially.
- AI is not an unrestricted execution controller.
