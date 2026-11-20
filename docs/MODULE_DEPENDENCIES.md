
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
- Uses public module interfaces.

### Execution Module
- May use Workflow public contracts.
- May use Temporal through an infrastructure adapter.
- May use Audit public contracts.

### Workflow Module
- Owns workflow definitions and versions.
- Must not access Execution's internal data.

### Identity Module
- Owns authentication and authorization data.
- Must not expose internal credentials or repositories.

### Audit Module
- Accepts important audit events.
- Owns audit records.

### Worker Runtime
- Runs as a separate application process.
- Communicates with Temporal.
- Must not access internal module repositories.

## 3. Forbidden Dependencies

- Direct cross-module database queries.
- Importing another module's internal repository.
- Accessing another module's private business logic.
- Direct database access from workflow workers.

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

Business Modules
    -> Audit Public Interface

Worker Runtime
    -> Temporal

## 6. Future Considerations

Module boundaries should allow selected modules
to become independent services in the future
without requiring a complete system redesign.
