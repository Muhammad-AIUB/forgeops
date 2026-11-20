
# ForgeOps - Worker Execution & Security Model

## 1. Execution Principle

ForgeOps uses allowlisted activity execution.

Workers must not execute arbitrary user-provided shell commands.

## 2. Activity Execution

- Activities must be explicitly registered.
- Each activity must validate its input.
- Activities must have execution timeouts.
- Activity results must be reported through Temporal.
- Unsupported activities must be rejected.

## 3. Approval Policy

- Low-risk activities may execute automatically.
- Sensitive activities require human approval.
- Destructive activities are blocked by default.
- Approval decisions must be auditable.

## 4. Security Requirements

- Apply the principle of least privilege.
- Isolate execution of untrusted code.
- Never expose secrets in execution logs.
- Restrict access to host resources.
- Do not mount the Docker socket into workers.
- Enforce execution time and resource limits.

## 5. Execution Isolation

The MVP will start with registered activities.

Untrusted build and test workloads must use an isolated execution environment before being enabled.

## 6. Future Improvements

- Per-execution sandbox containers.
- Resource quotas.
- Network access restrictions.
- Secret injection and rotation.
- Stronger execution isolation.
