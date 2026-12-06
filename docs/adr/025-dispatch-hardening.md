# ADR-025: Dispatch Hardening — Restart Fence, Key Rotation and Restricted Worker Runtime Launch

- **Status:** Proposed; requires owner approval before `Accepted`. Implementation committed on branch `chore/production-deployment-readiness` as `86b93d3` (code) and `446686f` (documentation). (This ADR was first written before those commits, against the uncommitted working tree.) The post-commit review fixes (addendum below) are committed in the two commits that follow `446686f` (code, then documentation). A follow-up fix from an independent review of those commits (Medium-1 and its hang gap, last addendum) is committed as `ccad011` (code and tests), with its documentation in the commit that follows it. All of these commits are pushed in PR #3; CI run `47442424438` (`pull_request`, head `b1c3456`, which contains them) completed successfully on all four jobs.
- **Date recorded:** 2026-12-04
- **Scope:** MVP; answers part of ADR-021 open points 1, 2 and 5
- **Amends:** nothing. ADR-021's decision text is unchanged.
- **Tested:** Yes, locally. See `docs/security/ADR-021-SECURITY-ASSESSMENT.md` §5.

## Context

The ADR-021 security assessment (`docs/security/ADR-021-SECURITY-ASSESSMENT.md`) found that, in the implemented dispatch protocol:

- the Worker Runtime replay cache was lost on restart (open point 2);
- keys could not be rotated without stopping both processes at once (open point 1);
- the Worker Runtime inherited the launcher's whole environment and ran without any process restrictions (open point 5 and security review M4);
- production fell back to local-development key paths.

The fixes for these change protocol behaviour (a new rejection code) and operational procedure (new settings, a new start command), so they are recorded here instead of being folded silently into ADR-021.

## Decision (proposed)

1. **Restart fence instead of a persistent replay store.** The Worker Runtime refuses every job whose `issuedAt` is at or before its own start time plus the clock-skew tolerance (`503 JOB_PREDATES_RUNTIME`, transient for the Control Plane Worker, which retries with a new `jobId` within a bounded try limit — see the post-commit review addendum). It starts listening only after twice the tolerance, so a job issued after the runtime is reachable is not fenced while the two clocks are within the tolerance (at exactly 5 s of skew the boundary job is fenced; a fenced job is retried with a new `jobId`). Together with the in-memory cache this gives replay protection across restarts without any storage the untrusted runtime would need to write to.
2. **One previous key per direction for rotation.** `CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH` (Worker Runtime) and `WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH` (Control Plane Worker) are optional. Removing the setting revokes the old key. Keys are identified in logs by a non-secret id (SHA-256 of the SPKI public key, 16 hex). No key id travels in the envelope; the verifier tries at most two trusted keys.
3. **Restricted launch.** `npm run start -w @forgeops/worker-runtime` starts the runtime with a minimal environment (five runtime settings plus OS variables) and under the Node.js permission model (reads limited to its code, dependencies and key files; no writes, child processes, workers, add-ons or WASI). In production the runtime refuses to start without those restrictions, and in every mode it refuses to start if a control-plane credential is in its environment.
4. **Fail-closed production configuration.** Neither process falls back to `.secrets/` paths in production; the Control Plane Worker validates its keys before polling Temporal; one key pair for both directions is refused; a non-loopback Worker Runtime URL must be `https` in production.

## Alternatives considered

- **Persistent replay journal on the Worker Runtime's disk.** Needs write access for the untrusted process and a persistent volume; does not help across instances. Rejected in favour of the fence.
- **Replay store in PostgreSQL or Redis.** Gives the untrusted runtime a credential; conflicts with ADR-021. Rejected.
- **Per-instance audience** (e.g. `forgeops-worker-runtime#<instance>`). Would make replay protection hold with several runtime instances. Deferred until more than one instance is needed (assessment R-03).
- **Key id in the envelope.** Not needed for two keys; can be added with a protocol version bump.
- **Container or OS-user isolation now.** Requires hosting that does not exist under $0 / no VPS. Remains a production requirement (assessment R-01, R-02).

## Consequences

- A Worker Runtime restart adds about 10 s before it accepts jobs. Dispatches during that time fail as "not ready" (the job did not run) and are retried by Temporal for about 60 s (6 tries with the current Registry); a restart longer than that fails those steps with `INFRASTRUCTURE` and the executions must be started again. *(Corrected by the post-commit review: as first committed, these retries shared the Registry's 2–3 tries with every other failure and could run out in about 6 s, before the runtime listened again.)*
- Correctness of expiry and the fence depends on clocks within 5 s (NTP required in production).
- Only one Worker Runtime instance per audience is supported.
- The Node.js permission model is a guard rail, not a sandbox: it does not stop malicious native code or network access.

## Re-review addendum (2026-12-05, still Proposed)

An independent re-review (`docs/security/ADR-021-SECURITY-ASSESSMENT.md` §11) found and fixed, within this proposal:

- **Decision 3, read allowlist.** The Node.js permission model follows symbolic links and junctions. The allowlist included the repository `node_modules`, where npm workspaces link to `apps/api` and `apps/web`, so the restricted runtime could read `apps/api/.env` (confirmed on a real process). The allowlist is now the runtime's dependency closure only, and a launch is refused if an allowed directory links outside it. The start-up restriction check also requires `fs.read` to be restricted. (It also lists `inspector`, but on Node.js 24 `process.permission.has('inspector')` is `false` in every case, so that entry proves nothing; the inspector is denied by the permission model itself — `inspector.open()` fails with `ERR_ACCESS_DENIED` — final review 2026-12-05.) The check cannot detect extra path-scoped grants (`--allow-fs-read=<dir>`, `--allow-fs-write=<dir>`) added by a launch that bypasses `npm run start`; only the launcher's plan defines the allowlist.
- **Single instance (Consequence 3).** The runtime now takes a host-local instance lock (loopback TCP port 4101) and refuses to start if it is held. It takes the lock after loading its configuration, removing unneeded environment variables and checking its process restrictions, and before the restart-fence listen delay and the HTTP server *(wording corrected by the post-commit review; the first version said "before anything else")*. The kernel releases it on exit or crash. It covers one host or container only; other replicas are not detected, so the deployment must still run exactly one replica.

The owner's decision points and the production isolation options are summarised in the assessment §12.

## Post-commit review addendum (2026-12-05, still Proposed)

A review of `86b93d3` / `446686f` (assessment §13) found and fixed:

- **C-1, restart retries (Decision 1).** Every dispatch failure shared the Registry's `maximumAttempts` (3, or 2) with a 2 s / 4 s backoff, so a step dispatched while the runtime restarted could fail permanently in about 6 s. Now the dispatch activity classifies each failed try: **not ready** (no connection, `503 JOB_PREDATES_RUNTIME`, `503 BUSY` — the job did not run), **may have run** (timeout, broken connection, 5xx, ...) or **permanent** (rejected job: bad signature, expired, ...). The plan gives Temporal enough tries for the Registry backoff to cover 60 s (6 tries today, at most 10); only "not ready" tries may go beyond the Registry's `maximumAttempts`. Permanent failures are still never retried; "may have run" failures keep their old limit. *(Incomplete as committed: a failure to record a verified result, to write the invalid-result audit event, or to check the result still used the raised try limit; see the independent review addendum.)* Retries stay in Temporal (visible in history, cancellable during the wait); the HTTP client still never retries. The fence is unchanged: a fenced job is never executed. Plans recorded before this change keep their old limits. No workflow code changed, so no Temporal versioning is needed.
- **C-2, configuration errors.** A malformed `WORKER_RUNTIME_URL` made `new URL()` throw inside a Zod 4 refinement; in the Control Plane Worker, where `loadConfig()` ran outside the error handler, the uncaught TypeError could print the whole value (its `input` property). Validation now never throws and names only the setting; `WORKER_RUNTIME_URL` also refuses a query or fragment (the client drops them silently); the Control Plane Worker loads its configuration inside its sanitised error handler. The Worker Runtime has no URL setting and was not affected.
- **C-3, wording.** The instance lock is taken after configuration, environment clean-up and the restriction check (see above); the code was right, the description was not.

Residual (documented in `docs/FAILURE_HANDLING.md` §2.1): a try that Temporal itself times out (Control Plane Worker crash, heartbeat timeout) is retried up to the plan's try limit, because the activity cannot see why the previous try ended; in that rare case a step can run up to 6 times instead of 3 (at-least-once, as before).

## Independent review addendum (2026-12-05, still Proposed)

An independent review of the C-1/C-2/C-3 commits (assessment §14) found nothing Critical or High and one Medium safety gap in C-1:

- **Medium-1, fixed in `ccad011` (not pushed when this addendum was written; subsequently pushed in PR #3).** After the Worker Runtime answered, an infrastructure error while recording the verified result, while writing the `dispatch.invalid_result` audit event, or while checking the result was retried up to the raised try limit (6) instead of the Registry's `maximumAttempts`, so a job could run up to 6 times instead of 3 (2 for `release.simulated-deploy`). Every such error is now retryable only below the Registry limit and non-retryable at it. The residual above was incomplete. Three open cases can still run a job more often than the Registry limit (up to the try limit, 6): a try that Temporal itself ends (Control Plane Worker crash or freeze, heartbeat timeout), and Low-1 and Low-2 below.
- **Medium-2, open.** "Not ready" tries use up Temporal try numbers, so a job that runs after a restart may get fewer retries than the Registry allows (safe direction). No heartbeat-based try counting exists.
- **Low-1, Low-2, open.** Two socket codes (`EHOSTUNREACH`, `ENETUNREACH`) can be reported after the job was delivered; 503 answers are unsigned, so on plain http something on the path could answer `503 BUSY` after forwarding the job. In both cases a try in which the job may have run is treated as "not ready" and can be retried up to the try limit (6) instead of the Registry limit.

- **Medium-1 hang gap, fixed in `ccad011` (not pushed when this addendum was written; subsequently pushed in PR #3).** A final review of the Medium-1 fix found that heartbeats stopped once the request ended and that the database writes had no time limit, so a write that hung for more than 30 s ended through Temporal's heartbeat timeout and was retried up to 6 times. Heartbeats now run until the try ends, and every write after the request is bounded (transaction-scoped statement, lock and idle-in-transaction timeouts; the pool's connect timeout; an 8 s deadline that destroys the connection; a 9 s activity deadline), so a hung write is an ordinary failure that follows the Registry limit. A try that Temporal itself ends now comes only from the Control Plane Worker crashing, freezing or losing Temporal for more than 30 s; Low-1 and Low-2 remain open and can also exceed the Registry limit. A client-side timeout does not prove a rollback: a `COMMIT` sent before the deadline can still complete on the server after it, and first-wins recording keeps that result when the try is retried. No shared database configuration changed.

Decision 1 is otherwise unchanged. Details and tests: assessment §14, `docs/FAILURE_HANDLING.md` §1 and §2.1.

## Related decisions

ADR-011 (credential-free activities), ADR-021 (boundary and protocol), ADR-024 (Node.js 24 provides the stable permission model).
