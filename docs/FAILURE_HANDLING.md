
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
