
# ForgeOps - Failure Handling & Reliability

## 1. Failure Categories

### Transient Failures
Examples:
- Network interruption
- Temporary service unavailability

These may be retried.

### Permanent Failures
Examples:
- Invalid configuration
- Invalid activity input
- Permission denied

These should not be retried automatically.

### Infrastructure Failures
Examples:
- Worker crash
- Temporary infrastructure outage

Temporal durability and activity recovery mechanisms
should help recover execution.

### Worker Runtime Dispatch Failures (ADR-021)
- Worker Runtime unreachable, connection refused, or
  dispatch timeout: transient. Temporal retries the
  dispatch activity for the same logical attempt,
  with a new job ID.
- Lost response after the Worker Runtime executed
  the job: the retry executes the activity again.
  Activities must be idempotent, and Execution
  deduplicates by `executionId + stepId + attempt`.
- Forged, malformed or schema-invalid result:
  permanent (non-retryable). The result is not
  recorded and an audit security event is created.

## 2. Retry Strategy

- Use exponential backoff.
- Apply maximum retry attempts.
- Add random jitter where appropriate.
- Use activity-specific retry policies.
- Do not retry non-retryable errors.

## 3. Timeout Strategy

Activities must define:
- Start-to-close timeout
- Schedule-to-close timeout
- Heartbeat timeout when appropriate

The control-plane dispatch activity's start-to-close
timeout is the activity's Registry timeout plus a
margin. The dispatch activity heartbeats while waiting
for the Worker Runtime (ADR-021 §4.8).

## 4. Idempotency

- Important activities must be designed to be idempotent.
- Use stable idempotency keys.
- Prevent duplicate side effects.
- Use downstream idempotency support where available.
- Persist operation results when necessary.

## 5. Deployment Safety

- Deployment activities must have explicit retry policies.
- Automatic retries require safe duplicate-operation handling.
- Production deployment must respect approval policies.

## 6. Execution Failure

- Exhausted retries may result in FAILED execution.
- Failure details must be recorded.
- Sensitive information must not appear in logs.
- Important failures must be auditable.

## 7. Future Improvements

- Dead-letter handling where appropriate.
- Advanced recovery strategies.
- Execution replay tooling.
- Failure notifications.
