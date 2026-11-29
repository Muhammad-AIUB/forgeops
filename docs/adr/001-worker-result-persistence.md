# ADR-001: Worker Results Persisted Through a Control Plane Task Queue

- **Status:** Accepted — **amended by [ADR-021](021-worker-runtime-outside-temporal.md)** (2026-11-30). D1 bullets 2–3 and the Consequence about the API process are superseded; D1 bullets 1 and 4, and F6, remain in force.
- **Date recorded:** 2026-11-29
- **Decisions covered:** D1, F6
- **Scope:** MVP

## Context

The Worker Runtime is a separate process (see ADR-002). Project rules state that workers never access module repositories or the database directly, and that modules never query another module's tables. The Execution module owns business execution status (`docs/EXECUTION_STATE_MACHINE.md` §6).

Activity results produced by the Worker must still end up in Execution's records. Temporal retries activities on transient failures, so the same result can be delivered more than once. Persisting results therefore needs a stable idempotency key, and the meaning of "attempt" inside that key must be unambiguous.

## Decision

**D1 — Result persistence path**

- The Worker Runtime does not access the ForgeOps application database.
- Worker results are persisted through a **Control Plane Task Queue**.
- An **API-side activity** (an activity implemented in the API / Control Plane process and served from that queue) updates Execution **through Execution's public interface**.
- The idempotency key for a persisted result is `executionId + stepId + attempt`.

**F6 — Meaning of `attempt`**

- `attempt` is the **interpreter-level logical step attempt**, not Temporal's internal activity retry counter.
- Temporal infrastructure retries of the same logical attempt **reuse the same idempotency key**.
- A **new logical attempt** of a step increments the attempt number, producing a new key.

## Alternatives Considered

- **Worker writes results directly to PostgreSQL.** Ruled out by D1: it breaks the module boundary and requires the Worker to hold database credentials.
- **Worker reports results to the API over a separate HTTP endpoint.** Not chosen: D1 keeps result delivery inside Temporal, which already provides durable delivery and retries.
- **A separate message broker for results.** Not chosen: project constraints forbid adding infrastructure without a concrete requirement.
- **Using Temporal's activity attempt counter as `attempt`.** Ruled out by F6: infrastructure retries would produce different keys and could persist the same logical result twice.

## Consequences

- The Worker holds no ForgeOps database credentials.
- Execution remains the only writer of execution state, through its public interface.
- Duplicate deliveries of the same logical attempt are harmless if Execution applies results idempotently by key.
- The API process must host the activity implementation for the Control Plane Task Queue, so it also acts as a Temporal worker for that queue.
- The interpreter (ADR-004) must track the logical attempt number in its workflow state.

## Related Decisions

- ADR-002 (D2) — Worker Runtime is a separate process.
- ADR-004 (D3, F5) — Generic workflow interpreter that owns logical attempts.
- ADR-003 (F7) — Module public interfaces instead of cross-module database access.

## Notes on Existing Documents

- `docs/WORKER_SECURITY_MODEL.md` §2 ("Activity results must be reported through Temporal") and `docs/MODULE_DEPENDENCIES.md` §3 ("Direct database access from workflow workers" forbidden) are consistent with this ADR.
- `docs/FAILURE_HANDLING.md` §4 asks for "stable idempotency keys" without defining one; this ADR defines the key. No contradiction.

## Amendment (ADR-021, 2026-11-30)

The original decision above is kept unchanged for history.

**Superseded:**
- "Worker results are persisted through a **Control Plane Task Queue**."
- The **API-side activity** served from that queue.
- The Consequence "The API process must host the activity implementation … so it also acts as a Temporal worker".

**Why:**
- The project owner required that the Worker Runtime hold **no Temporal credentials**. It must also be unable to signal or approve workflows, and unable to change execution state directly. A Temporal worker cannot meet that requirement.
- Under the proposed Vercel-first hosting, the API runs as time-limited Functions. It therefore cannot be a long-running Temporal worker.

**Now:**
- A trusted **Control Plane Worker** runs the interpreter.
- It dispatches each step to the Worker Runtime over an authenticated channel and receives the result in the response.
- It validates the result and records it **through Execution's public interface**.
- See ADR-021 §2 and §4.

**Still in force:**
- The Worker Runtime does not access the ForgeOps database.
- Execution is the only writer of execution state.
- The idempotency key `executionId + stepId + attempt`.
- F6 (logical attempt).

ADR-001 rejected "Worker reports results to the API over a separate HTTP endpoint" because result delivery should stay inside Temporal. ADR-021 keeps the spirit of that rejection: there is still **no result endpoint on the control plane**. The result returns in the response to the control plane's own request, and the durable retry stays in Temporal, through the dispatch activity.
