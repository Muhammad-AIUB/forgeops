
# ForgeOps - Workflow Definition Format

## 1. Definition Format

ForgeOps uses a versioned JSON-based workflow definition.

JSON is the internal representation.

YAML import/export may be considered in the future.

## 2. Workflow Structure

A workflow definition contains:

- name
- steps

Each step contains:

- id
- activity
- inputs

The version number is not part of the client-authored
JSON. The server assigns workflow version numbers (ADR-005).

## 3. Execution Model

MVP supports sequential workflow execution.
Steps run in the order of the `steps` array.
MVP definitions have no `dependsOn` field (ADR-006).

Parallel execution, conditional branching and
visual workflow builders are future improvements.

## 4. Activity Registry

- Activities must be explicitly registered.
- Unknown activities must be rejected.
- Each activity must validate its input.
- Arbitrary shell commands are not allowed.
- Activity implementations remain controlled by the Worker Runtime.
- The Activity Registry defines the minimum approval
  requirement of each activity. A workflow step may add
  approval requirements but cannot lower or bypass the
  Registry's minimum (ADR-008).

## 5. Validation

- Workflow definitions must pass schema validation.
- Step IDs must be unique.
- A step that would weaken the Registry's minimum
  approval requirement must be rejected (ADR-008).
- Invalid definitions must not be executable.
- Workflow versions must be immutable after publication.
- Draft versions cannot be executed. Starting an execution
  pins an explicit published workflow version ID (ADR-005).

## 6. Reliability

- Activities must define appropriate timeouts.
- Retry policies must be controlled by the system.
- Important activities should be designed to be idempotent.
- Execution failures must be reported to Temporal.

## 7. Future Improvements

- DAG-based execution.
- Parallel activities.
- Conditional branching.
- YAML import/export.
- Visual workflow builder.
