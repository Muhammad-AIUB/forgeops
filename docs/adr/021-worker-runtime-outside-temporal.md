# ADR-021: Worker Runtime Outside Temporal, with Authenticated Job Dispatch from a Trusted Control Plane Worker

- **Status:** Accepted (boundary and component roles). The dispatch protocol details in §4 are a **recommended design** and are not yet approved; the open points are listed in §7.
- **Date recorded:** 2026-11-30
- **Decisions covered:** P3-I (project owner decisions 6–11, 14, 15)
- **Scope:** MVP architecture
- **Amends:** ADR-001, ADR-002, ADR-004
- **Tested:** **No.** Nothing in this ADR has been implemented or tested. Local validation is planned in `docs/VERCEL_FIRST_SPIKE_PLAN.md`.

## Context

ADR-001, ADR-002 and ADR-004 describe the Worker Runtime as a **Temporal worker**. It polls task queues, runs the interpreter and activities, and returns results through a Control Plane Task Queue. ADR-001 also requires the **API process** to host the Control Plane activity, so the API process is itself a Temporal worker.

Two things changed this:

1. **The security requirement became stricter.** The owner decided that the Worker Runtime must have:
   - no Temporal credentials;
   - no database credentials;
   - no ability to signal or approve workflows;
   - no direct ability to change execution state.

   A Temporal worker needs a Temporal connection. With namespace-level Temporal permissions, a worker credential could also start or signal workflows. This is documented for Temporal Cloud; per-task-queue restriction is not documented (see `docs/VERCEL_FIRST_ARCHITECTURE_EVALUATION.md`). The old model therefore cannot meet the new requirement.
2. **The proposed hosting changed.** Under the Vercel-first direction the API runs as Vercel Functions, which have a maximum duration. An API Function therefore cannot be a long-running Temporal worker (evaluation report §2).

The project owner selected **Option 1** from `docs/VERCEL_FIRST_SPIKE_PLAN.md` §3.3: the Worker Runtime operates outside Temporal.

## Decision

### 1. Components and roles

| Component | Trust | Runs | Holds |
|---|---|---|---|
| **API** (Vercel Function under the proposed hosting) | Trusted control plane | Business modules. Acts as a Temporal **client** only: starts workflows, and lets Execution signal approvals (ADR-007). | DB credentials, Temporal client credential |
| **Control Plane Worker** | **Trusted** control plane | The **generic Temporal workflow interpreter** (ADR-004), and the activities that dispatch jobs and record results. It is the same codebase as the API, started as a long-running worker process. It is not a business module. | DB credentials (through module interfaces only), Temporal worker credential, the job-signing key |
| **Worker Runtime** | **Untrusted** executor | **Allowlisted, credential-free activity implementations** (ADR-011) only, executed on request. | Only the material it needs to verify jobs and to authenticate itself to the Control Plane Worker. **No** Temporal credentials, **no** database credentials, **no** API credentials. |

- **Which component runs the Temporal workflow interpreter:** the **Control Plane Worker**.
- **Which component executes activities:** the **Worker Runtime** executes the allowlisted activity logic. The Control Plane Worker runs only control activities (dispatch, validation, recording); it never runs workflow-step logic itself.
- **Temporal communication** is limited to the trusted control plane: the API, which is a client only, and the Control Plane Worker, which is a worker and client. Within the business modules, the Execution module remains the only one that talks to Temporal (ADR-007, `docs/MODULE_DEPENDENCIES.md`). Its Temporal adapter runs in both trusted processes.
- **The Worker Runtime never connects to Temporal, the database or the API.**

### 2. Result path (replaces ADR-001 D1, bullets 2–3)

1. The interpreter, on the Control Plane Worker, reaches a step and schedules a **dispatch activity** on the Control Plane Worker.
2. The dispatch activity sends a signed **job** to the Worker Runtime over the authenticated channel (§4).
3. The Worker Runtime executes the allowlisted activity and returns a **result** over the same channel.
4. The dispatch activity validates the result (§4.5).
5. The dispatch activity records the result **through the Execution module's public interface**, idempotently by `executionId + stepId + attempt`.

ADR-001's idempotency key and F6 (meaning of `attempt`) are **unchanged**.

### 3. Exclusive control of approvals and execution state

- **Approvals** enter only through the API. The path is: Owner action → Approvals module (self-approval check, ADR-009) → Execution public interface → Execution signals Temporal (ADR-007).
- The Worker Runtime cannot take part in approvals:
  - It has no Temporal credential, so it cannot signal.
  - It has no API credential, so it cannot call approval endpoints.
  - The interpreter that waits for approval runs on the trusted Control Plane Worker.
- **Execution state** is written only by the Execution module, either from the API or from the Control Plane Worker. The Worker Runtime's output is **data**, never a command:
  - its `outcome` field can only select between transitions that the interpreter allows for that step;
  - it cannot set an execution status, approve, skip a step, or choose the next step.

### 4. Job dispatch protocol (recommended minimal design — not yet approved)

#### 4.1 Direction and transport
- **Recommended:** a **synchronous request/response push**.
  - The Control Plane Worker sends a job to an endpoint exposed by the Worker Runtime.
  - The result comes back in the **response to that same request**.
  - There is no result-submission endpoint on the control plane at all. Results therefore cannot be pushed or replayed into the control plane from outside.
- **Transport:** TLS for any non-local deployment. Local spike runs may use plain HTTP on localhost only.
- **Rejected alternatives in this ADR:**
  - **Worker Runtime pulls jobs from the control plane.** It would need a credential to call the control plane, plus a job store.
  - **Results through a separate callback endpoint on the control plane.** It adds an inbound surface that accepts results.

#### 4.2 Authentication (recommended; protocol choice open)
Both directions must be authenticated.

- **Control Plane → Worker Runtime.** Each job envelope is **signed** by the Control Plane Worker using an asymmetric key, for example Ed25519 or a JWS with EdDSA. The Worker Runtime holds **only the public key** and rejects unsigned or badly signed jobs.
- **Worker Runtime → Control Plane.** The result must come from the genuine Worker Runtime. Two options:
  - **(a)** The Control Plane Worker verifies the Worker Runtime's TLS server certificate against a pinned certificate or CA.
  - **(b)** The Worker Runtime also signs each result with its own private key, and the Control Plane Worker verifies it with the Worker Runtime's public key.

  Option (b) works regardless of transport and is recommended. The Worker Runtime's signing key grants **no** access to anything. It only attests "this result came from the Worker Runtime".
- **Alternative:** mutual TLS for both directions. This is acceptable if preferred, at the cost of certificate management.

The final choice of algorithm, key format and key distribution is an **open point** (§7).

#### 4.3 Job identity and one-time authorization
Each dispatch creates a job envelope.

| Field | Purpose |
|---|---|
| `jobId` | Random, unique per dispatch try |
| `executionId`, `stepId`, `attempt` | Correlation to the ADR-001 idempotency key |
| `activityType`, `activityVersion` | Must be in the Worker Runtime's local allowlist |
| `input` | Secret-free (ADR-011), schema-validated by the control plane before sending |
| `issuedAt`, `expiresAt` | Short validity window |
| `audience` | Identifies the intended Worker Runtime |
| `signature` | See §4.2 |

The job is **one-time authorized**:

- The Worker Runtime rejects a job that is expired, addressed to another audience, signed incorrectly, for an activity not in its allowlist, or carries a `jobId` it has already accepted.
- To enforce the last rule, the Worker Runtime keeps a replay cache of accepted `jobId`s until each one expires.
- A **retry of the same logical attempt**, for example a Temporal activity retry after a lost response, creates a **new `jobId`** with the **same** `executionId + stepId + attempt`.

#### 4.4 Correlation
The result envelope echoes:

- `jobId`, `executionId`, `stepId` and `attempt`;
- a hash of the received job envelope.

The Control Plane Worker accepts a result only if all of these match the job it sent in this request.

#### 4.5 Result validation
The Control Plane Worker validates, in this order:

1. Signature or channel authentication (§4.2).
2. Correlation fields and job hash (§4.4).
3. `outcome` is one of the allowed values: `succeeded` or `failed`, with a failure category from `docs/FAILURE_HANDLING.md`.
4. `output` matches the **result schema registered for that activity type and version** in the Activity Registry, and is within a size limit.
5. `output` contains no fields that the control plane treats as control data, such as status, approval or next step. They are stripped or rejected per schema.

#### 4.6 Replay and duplicate results
- **Replay into the control plane:** not possible by design (§4.1). There is no endpoint that accepts results.
- **Replay of an old job into the Worker Runtime:** rejected by expiry and the replay cache. If the Worker Runtime restarts, its cache is lost; the short expiry window is what bounds replay in that case (§7).
- **Duplicate results for the same logical attempt**, for example after a Control Plane Worker retry:
  - Execution applies them idempotently by `executionId + stepId + attempt`. The first recorded result wins.
  - A later duplicate with **identical** content is ignored.
  - A later duplicate with **different** content is not applied and is recorded as an audit security event.

#### 4.7 Forged or malformed results
A result that fails any check in §4.5:

- is **not** recorded as a step result;
- makes the step attempt fail with a **non-retryable** error;
- creates an **audit security event**.

It is not retried automatically, because an invalid result may indicate a compromised or misconfigured Worker Runtime. Whether an operator may then start a new logical attempt is governed by the normal failure handling.

#### 4.8 Worker Runtime disconnection and timeouts
- The dispatch activity has a start-to-close timeout derived from the activity's Registry timeout plus a margin. It heartbeats while it waits.
- If the Worker Runtime is **unreachable, refuses the connection, or times out**, this is a **transient** failure. Temporal retries the dispatch activity under its retry policy, using the same logical attempt and a new `jobId`.
- If retries are exhausted, the step fails and the execution follows `docs/EXECUTION_STATE_MACHINE.md` (FAILED, or TIMED_OUT for an execution timeout).
- **Lost response after execution.** If the Worker Runtime finished the job but the response was lost, the retry executes the activity again. Activities must therefore be idempotent (`docs/FAILURE_HANDLING.md` §4), and Execution deduplicates the recorded result.
- If the **Control Plane Worker** crashes or restarts, Temporal resumes the interpreter and retries the in-flight dispatch activity. Durable state stays in Temporal.

### 5. What stays unchanged
- ADR-001: idempotency key `executionId + stepId + attempt`, F6, "the Worker Runtime does not access the ForgeOps database", and "Execution remains the only writer of execution state".
- ADR-002: the five business modules. The Worker Runtime remains a separate process and not a business module.
- ADR-004: generic interpreter, immutable secret-free snapshot as Temporal input, allowlisted activities only, payload and history limits.
- ADR-007, ADR-009: the approval flow and the self-approval prohibition.
- ADR-017: the Temporal UI remains private and is never publicly exposed. The owner reaffirmed this (P3-I decision 15).

## Alternatives Considered

- **Worker Runtime as a restricted Temporal worker** on self-hosted Temporal with an `Authorizer`. Not chosen:
  - it still needs a Temporal credential;
  - per-task-queue restriction is not documented;
  - self-hosting conflicts with "no VPS".
- **Worker Runtime as a Temporal worker with a namespace credential**, the ADR-001/004 model. Not chosen: the credential could start or signal workflows, including approvals.
- **Merging the Control Plane Worker and the Worker Runtime.** Not chosen: untrusted activity code would run next to DB and Temporal credentials.
- **Worker Runtime pulls jobs from the control plane.** Not chosen: the Worker Runtime would need a credential to call the control plane.

## Consequences

- **A new trusted process exists: the Control Plane Worker.** It needs an always-on host. Under the $0 / no-VPS constraints, **no production host is identified**; production feasibility remains unresolved (P3-I decision 5).
- **The Worker Runtime needs an inbound endpoint.** The previous model had none. Where it is hosted in production is unresolved.
- **ADR-001's statement that "the API process must host the Control Plane activity" no longer applies.** That role moves to the Control Plane Worker.
- **Every activity needs a registered result schema** in the Activity Registry, versioned with the activity.
- **A Worker Runtime compromise is contained.** The Worker Runtime can affect only the data returned for jobs it is sent. It cannot approve, signal, write state or reach the database. Even so, a compromised runtime can return wrong but well-formed results; see Limitations.
- **The Worker Runtime's network egress** should be limited to what allowlisted activities need. This is not yet designed (`docs/WORKER_SECURITY_MODEL.md` §6).
- **Worker code version pinning** is mandatory for future production deployment (P3-I decision 14). It applies to the Control Plane Worker, which runs the interpreter. Activity versions are pinned through `activityVersion` in the job. The mechanism is not yet designed.

### Limitations (security)
- A compromised Worker Runtime can still return **well-formed but false** results for jobs it receives. Schema validation cannot detect semantic falsehood.
- The replay cache is in memory. After a Worker Runtime restart, replay protection relies only on job expiry.
- Key management is not designed: generation, storage, rotation and revocation.
- Nothing here has been tested.

## Related Decisions

- ADR-001 (D1, F6) — amended: result path and hosting of the Control Plane activity.
- ADR-002 (D2) — amended: the Worker Runtime is outside Temporal; a Control Plane Worker process is added.
- ADR-004 (D3, F5) — amended: where the interpreter runs and how activities are executed.
- ADR-007 (F1, F3), ADR-009 (F4) — unchanged; approvals stay in the trusted control plane.
- ADR-011 (F8) — credential-free activities; secret-free job input.
- ADR-017 (F9) — unchanged and reaffirmed.

## Open Points (not decided by this ADR)

1. The authentication mechanism: signed envelopes (§4.2 b) or mutual TLS. Also the algorithm, key format, key storage, rotation and revocation.
2. The job validity window (`expiresAt`), and whether the replay cache should survive Worker Runtime restarts.
3. Size limits for job input and result output.
4. Where the Activity Registry and its result schemas live, and how the Control Plane Worker and the Worker Runtime stay on the same Registry version.
5. Network egress restrictions for the Worker Runtime.
6. The worker code version pinning mechanism for production (decision 14).
7. Production hosting of the Control Plane Worker and the Worker Runtime under $0 and no VPS (unresolved).
8. Whether an operator may start a new logical attempt after a forged-result failure, and what audit severity applies.

## Notes on Existing Documents

Updated together with this ADR:

- `docs/WORKER_SECURITY_MODEL.md`
- `MODULE_BOUNDARIES.md` §6
- `docs/MODULE_DEPENDENCIES.md`
- `docs/EXECUTION_STATE_MACHINE.md` §6
- `docs/FAILURE_HANDLING.md`
- `docs/VERCEL_FIRST_SPIKE_PLAN.md`

Not updated, and now partly outdated in their worker descriptions:

- `docs/VERCEL_FIRST_ARCHITECTURE_EVALUATION.md`: historical evaluation; its Option A diagram shows the Worker Runtime polling Temporal.
- `README.md` "Proposed architecture" and "MVP modules": they describe Worker results returning "through a Control Plane Task Queue" from the Worker Runtime.
- `DEPLOYMENT_ARCHITECTURE.md`.

## Implementation Status Note (added 2026-12-04)

This note records the state of the code; it does not change the decision above.

- The header line "Tested: No. Nothing in this ADR has been implemented or tested" is historical. The boundary and the §4 protocol are implemented (Ed25519 in both directions, synchronous request/response, correlation and job hash, §4.5 result validation) and covered by unit, PostgreSQL and Temporal integration tests.
- Security assessment: `docs/security/ADR-021-SECURITY-ASSESSMENT.md`.
- Proposed follow-up decisions (restart fence, key rotation, restricted launch, fail-closed production configuration): ADR-025 (Proposed).
- The Limitations bullet "the replay cache is in memory; after a restart replay protection relies only on job expiry" no longer describes the code once ADR-025's restart fence is in place; the cache is still in memory and per process.
