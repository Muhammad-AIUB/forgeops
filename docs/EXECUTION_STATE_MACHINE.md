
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
- Worker executes registered activities.
- Audit Module records important state transitions.

## 7. Reliability

- State updates must be idempotent.
- Duplicate events must not corrupt execution state.
- Invalid state transitions must be rejected.
- Cancellation must support safe cleanup.
