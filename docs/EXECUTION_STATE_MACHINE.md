
# ForgeOps - Workflow Lifecycle & Execution State Machine

## 1. Workflow Definition Lifecycle

Initial states:
- DRAFT
- PUBLISHED

Rules:
- Draft definitions can be edited.
- Definitions must pass validation before publishing.
- Published versions are immutable.
- Changes require a new version.

## 2. Execution States

- QUEUED
- RUNNING
- WAITING_FOR_APPROVAL
- COMPLETED
- FAILED
- CANCELLING
- CANCELLED
- TIMED_OUT

## 3. State Transition Rules

- New executions start in QUEUED.
- Accepted executions transition to RUNNING.
- Sensitive activities may require WAITING_FOR_APPROVAL.
- Approved activities may resume execution.
- Successful executions become COMPLETED.
- Unrecoverable failures become FAILED.
- Cancellation begins with CANCELLING.
- Successfully stopped executions become CANCELLED.
- Execution timeout results in TIMED_OUT.
- An active execution whose Temporal workflow is definitely gone becomes FAILED with failure category
  `ORCHESTRATION_WORKFLOW_UNAVAILABLE`. "Gone" means terminated, failed or timed out outside the
  interpreter, cancelled without a ForgeOps cancel, or confirmed not found. A cancelled workflow of a
  CANCELLING execution finishes as CANCELLED. A workflow that completed, or whose state cannot be
  determined, leaves the execution unchanged and is reported for investigation. Applied only by the
  Execution module's reconciliation under the execution row lock (ADR-023, proposed).

## 4. Terminal States

Terminal states:
- COMPLETED
- FAILED
- CANCELLED
- TIMED_OUT

Terminal executions cannot be restarted.
A new execution must be created to run again.

## 5. Retry Policy

- Activity failures may trigger retries.
- Retry policies are controlled by the system.
- Exhausted retries result in execution failure.
- Important activities should be idempotent.

## 6. State Ownership

- Execution Module owns business execution status.
- Temporal owns durable workflow orchestration.
- The Control Plane Worker runs the workflow interpreter (ADR-021).
- The Worker Runtime executes dispatched, allowlisted activities. It cannot change execution status. Its results are data, validated by the Control Plane Worker and recorded only through the Execution module (ADR-021).
- Audit Module records important state transitions.

## 7. Reliability

- State updates must be idempotent.
- Duplicate events must not corrupt execution state.
- Invalid state transitions must be rejected.
- Cancellation must support safe cleanup.
