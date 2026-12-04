
# ForgeOps - Worker Execution & Security Model

## 1. Execution Principle

ForgeOps uses allowlisted activity execution.

Workers must not execute arbitrary user-provided shell commands.

### 1.1 Trusted and untrusted workers (ADR-021)

| | Control Plane Worker | Worker Runtime |
|---|---|---|
| Trust | Trusted | Untrusted executor |
| Runs | Temporal workflow interpreter; dispatch, validation and recording activities | Allowlisted, credential-free activity logic only |
| Temporal | Worker and client | **No access, no credentials** |
| ForgeOps database | Through module interfaces (Execution) only | **No access, no credentials** |
| ForgeOps API | — | **No access, no credentials** |
| Approvals / signals | Approval signals come only from Execution, after the Approvals module records a decision | **Cannot signal or approve** |
| Execution state | Recorded only through the Execution module | **Cannot change it**; its output is validated data |

The two roles must not be merged without an explicit security analysis.

## 2. Activity Execution

- Activities must be explicitly registered.
- Each activity must validate its input.
- Activities must have execution timeouts.
- Activity results are returned to the Control Plane Worker over the authenticated dispatch channel. They are validated there and recorded through the Execution module (ADR-021). *(This replaces the earlier rule "Activity results must be reported through Temporal".)*
- Unsupported activities must be rejected.
- Each activity has a registered, versioned result schema. Results that do not match are rejected (ADR-021 §4.5).

### 2.1 Job dispatch (summary of ADR-021 §4)

The protocol details are a recommended design and are not yet approved.

- The Control Plane Worker sends a **signed, one-time job** to the Worker Runtime, and the result returns in the response.
- **There is no result-submission endpoint on the control plane.**
- **Job identity and one-time authorization:**
  - each job carries a unique `jobId`, `executionId`, `stepId`, `attempt`, the activity type and version, issue and expiry times, and an audience;
  - the Worker Runtime rejects jobs that are expired, unsigned, replayed or not on its allowlist.
- **Result checks:** the Control Plane Worker checks the result's authenticity, its correlation to the job, the outcome value, the result schema and its size.
  - A forged or malformed result is not recorded.
  - It fails the attempt as non-retryable and creates an audit security event.
- **Duplicates:** duplicate results for the same `executionId + stepId + attempt` are deduplicated by Execution. Conflicting duplicates are audited.
- **Failures:** an unreachable or timed-out Worker Runtime is a transient failure, retried by Temporal with a new `jobId` within a bounded try limit. A try where the job certainly did not run (no connection, restart fence, busy) may use up to 6 tries (about 60 s); a try that may have run the activity (including one whose verified result could not be recorded, because the database failed or hung past its bounded deadline) is retried only within the Registry's `maximumAttempts`; a rejected job (bad signature, expired, ...) is never retried. A database timeout does not prove that nothing was stored (a `COMMIT` sent before the deadline can still complete on the server); first-wins recording keeps such a result on retry. Three open cases can still retry a try that may have run up to the try limit instead of the Registry limit: a try that Temporal itself times out (Control Plane Worker crash or freeze, Temporal connection lost for more than 30 s); `EHOSTUNREACH` or `ENETUNREACH` reported after the job was delivered, which is treated as "not ready" (Low-1); and, on plain http, a `503 BUSY` answered by something on the path after forwarding the job (Low-2) (`FAILURE_HANDLING.md` §1, §2.1).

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

Implemented (2026-12-04, `docs/security/ADR-021-SECURITY-ASSESSMENT.md`, ADR-025 Proposed):

- minimal environment: the launcher passes only Worker Runtime settings; the runtime refuses to start with control-plane credentials and scrubs its environment;
- Node.js permission model: reads only of its code, its runtime dependency closure and key files; no writes, child processes, worker threads, add-ons, WASI or inspector (required in production). The permission model follows symbolic links and junctions, so the repository `node_modules` (which links to the other workspaces) is never allowed as a whole, and the launch is refused if an allowed directory links outside the allowlist (re-review 2026-12-05);
- restart fence and in-memory replay cache; key rotation with one previous key;
- single-instance lock per host (loopback port 4101); other hosts or containers are not detected.

Not implemented (infrastructure): dedicated OS user or container, network egress filtering, CPU/memory limits, per-job sandbox. The permission model is a guard rail, not a security sandbox.

Untrusted build and test workloads must use an isolated execution environment before being enabled.

## 6. Future Improvements

- Per-execution sandbox containers.
- Resource quotas.
- Network access restrictions.
- Secret injection and rotation.
- Stronger execution isolation.
- Dispatch key storage in a secret manager and automated rotation (manual rotation with a previous key is implemented; ADR-025 Proposed).
