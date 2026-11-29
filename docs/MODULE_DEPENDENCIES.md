
# ForgeOps - Module Dependency Design

## 1. Architectural Principle

ForgeOps follows a Modular Monolith architecture.

Modules communicate through explicit public
interfaces and must not access another module's
internal implementation.

## 2. Allowed Dependencies

### API Layer
- May communicate with Identity.
- May communicate with Workflow.
- May communicate with Execution.
- May communicate with Approvals.
- May communicate with Audit.
- Uses public module interfaces.

### Execution Module
- May use Workflow public contracts.
- May use Temporal through an infrastructure adapter.
- May use Audit public contracts.
- Is the only business module that communicates with Temporal (ADR-007).

### Approvals Module
- Records approval decisions.
- Calls Execution through its public interface (ADR-007).
- May use Audit public contracts.
- Must not communicate with Temporal directly. Execution signals Temporal.

### Workflow Module
- Owns workflow definitions and versions.
- Must not access Execution's internal data.

### Identity Module
- Owns authentication and authorization data.
- Must not expose internal credentials or repositories.

### Audit Module
- Accepts important audit events.
- Owns audit records.

### Control Plane Worker (ADR-021)
- Trusted application process; same codebase as the API; not a business module.
- Runs the Temporal workflow interpreter.
- Uses Execution's public interface and Temporal adapter.
- Dispatches signed jobs to the Worker Runtime.

### Worker Runtime
- Runs as a separate application process, outside Temporal (ADR-021).
- Executes allowlisted activities only when the Control Plane Worker sends it a signed job.
- Must not access internal module repositories.
- Must never access the ForgeOps database, Temporal or the ForgeOps API, and holds no credentials for them.

### Worker Result Persistence (ADR-001, amended by ADR-021)
- The Worker Runtime returns each result in the response to the job request.
- There is no result endpoint on the control plane.
- The Control Plane Worker validates the result and calls Execution's public interface.
- Execution persists the result through its own module logic, idempotently by `executionId + stepId + attempt`.

## 3. Forbidden Dependencies

- Direct cross-module database queries.
- Importing another module's internal repository.
- Accessing another module's private business logic.
- Direct database access from workflow workers.
- Any connection from the Worker Runtime to Temporal, the database or the ForgeOps API (ADR-021).

## 4. Communication Rules

- Use public interfaces for in-process module communication.
- Use explicit contracts for worker activities.
- Keep infrastructure details behind adapters.
- Avoid unnecessary circular dependencies.

## 5. Dependency Direction

API Layer
    -> Business Modules

Execution Module
    -> Workflow Public Interface
    -> Temporal Adapter

Approvals Module
    -> Execution Public Interface
    -> Audit Public Contract

Business Modules
    -> Audit Public Interface

Control Plane Worker (interpreter + control activities)
    -> Temporal (through Execution's Temporal adapter)
    -> Execution Public Interface
    -> Worker Runtime (signed job dispatch, ADR-021)

Worker Runtime
    -> (no dependencies on ForgeOps components or Temporal)

## 6. Future Considerations

Module boundaries should allow selected modules
to become independent services in the future
without requiring a complete system redesign.
