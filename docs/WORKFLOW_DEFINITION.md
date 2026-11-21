
# ForgeOps - Workflow Definition Format

## 1. Definition Format

ForgeOps uses a versioned JSON-based workflow definition.

JSON is the internal representation.

YAML import/export may be considered in the future.

## 2. Workflow Structure

A workflow definition contains:

- name
- version
- steps

Each step contains:

- id
- activity
- inputs
- dependsOn

## 3. Execution Model

MVP supports sequential workflow execution.

Parallel execution, conditional branching and
visual workflow builders are future improvements.

## 4. Activity Registry

- Activities must be explicitly registered.
- Unknown activities must be rejected.
- Each activity must validate its input.
- Arbitrary shell commands are not allowed.
- Activity implementations remain controlled by the Worker Runtime.

## 5. Validation

- Workflow definitions must pass schema validation.
- Step IDs must be unique.
- Dependencies must reference valid steps.
- Invalid definitions must not be executable.
- Workflow versions must be immutable after publication.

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
