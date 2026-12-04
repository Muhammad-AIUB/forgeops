# ADR-021 Security Assessment — Execution Trust Boundary

- **Date:** 2026-12-04
- **Branch / base commit:** `chore/production-deployment-readiness` at `4f615d0` (uncommitted changes)
- **Runtime:** Node.js 24.23.0 (ADR-024)
- **Status:** Assessment of the current implementation, independently re-reviewed on 2026-12-05 (§11, §12). ForgeOps is **not** production-ready; see §10.
- **Related:** ADR-021, ADR-025 (Proposed, written with this assessment), `docs/WORKER_SECURITY_MODEL.md`, `docs/FAILURE_HANDLING.md`

## 1. Scope

The execution trust boundary between:

1. API / control plane (`apps/api`, Execution, Approvals and Audit modules)
2. Temporal orchestration (interpreter workflow, `apps/api/src/orchestration/workflows`)
3. Trusted Control Plane Worker (`apps/api/src/control-plane-worker.ts`, `orchestration/activities`, `orchestration/dispatch`)
4. Untrusted Worker Runtime (`apps/worker-runtime`)
5. Activity execution and result delivery (`packages/contracts/src/dispatch.ts`, `activity-registry.ts`)

Out of scope: web UI, authentication flows (reviewed earlier; unchanged here), hosting providers.

The assessment was made from the code, not from the documents. Where they differed, the code is described and the document was corrected (ADR-021 carried a "nothing implemented or tested" status that was no longer true; see the dated note added to it).

## 2. Architecture and trust boundaries (as implemented)

```
Owner/Operator ──HTTPS──▶ API (trusted) ──Temporal client──▶ Temporal
                              │                                 │
                         PostgreSQL ◀── module interfaces ── Control Plane Worker (trusted)
                                                                │  signed job (Ed25519, control-plane key)
                                                                ▼  POST /jobs (synchronous)
                                                         Worker Runtime (untrusted)
                                                                │  signed result in the SAME response
                                                                ▼  (Ed25519, worker-runtime key)
                                         Control Plane Worker verifies → Execution.recordStepResult
```

Lifecycle and where untrusted data crosses a boundary (✱):

| # | Step | Code |
|---|---|---|
| 1 | Execution created (QUEUED) by the API | `modules/execution/execution.service.ts` |
| 2 | Interpreter workflow started on `CONTROL_PLANE_TASK_QUEUE` | `modules/execution/temporal/temporal-client.gateway.ts` |
| 3 | Control Plane Worker runs the interpreter and control activities | `orchestration/worker/run-control-plane-worker.ts` |
| 4 | Step activity looked up in the allowlisted Registry; input re-validated | `control-plane.activities.ts` `dispatchStep` |
| 5 | Job built (new random `jobId`, 60 s validity) and signed | `orchestration/dispatch/job-envelope.ts` `buildJobPayload`, `signJob` |
| 6 | ✱ Job sent to the Worker Runtime | `orchestration/dispatch/worker-runtime.client.ts` |
| 7 | ✱ Worker Runtime validates envelope → signature → schema → window → restart fence → Registry → replay cache → input | `apps/worker-runtime/src/job-processor.ts` `authorize` |
| 8 | Allowlisted, credential-free activity runs in-process | `apps/worker-runtime/src/activities/index.ts` |
| 9 | ✱ Result signed and returned in the HTTP response | `job-processor.ts` `signResult`, `server.ts` |
| 10 | ✱ Control Plane Worker verifies signature → correlation + job hash → outcome → size + schema → no control keys | `job-envelope.ts` `verifyResult` |
| 11 | Execution module records the result idempotently (row lock, unique key) and is the only state writer | `modules/execution/execution-control.service.ts` `recordStepResult` |
| 12 | Audit events (append-only at application level) and notifications | `modules/audit`, `modules/notifications` |

Credentials per process (verified in code and by `apps/worker-runtime/src/isolation.test.ts`):

| Process | Holds |
|---|---|
| API | `DATABASE_URL`, Temporal client credential. No dispatch keys (it never dispatches; keys are optional in its configuration). |
| Control Plane Worker | `DATABASE_URL`, Temporal worker credential, control-plane signing private key, worker-runtime public key(s). |
| Worker Runtime | Control-plane public key(s), worker-runtime private key. Nothing else: the launcher passes no other variable and the runtime refuses to start if a control-plane credential is present. |

Signing design: **asymmetric Ed25519 in both directions** (already implemented before this assessment). It stays: the Worker Runtime only ever holds a public key for job verification, so a compromised runtime cannot mint jobs. HMAC would have required the shared secret inside the untrusted process and was not considered further.

## 3. Threat model

Severity is for the **current** code after this assessment's fixes unless the row says "before fix". "App" = fixable in application code; "Infra" = needs infrastructure or operations.

### 3.1 Job authenticity and integrity

| Threat | Code path | Mitigation | Remaining weakness | Sev. | App / Infra |
|---|---|---|---|---|---|
| Forged job | `job-processor.ts:113` | Ed25519 verify with control-plane public key(s) before any other field is trusted | None known | Low | App |
| Modified field | `canonicalJson` `dispatch.ts:95` | Signature over canonical JSON of the whole payload; strict schemas | **F-01 (fixed)**: before the fix a `__proto__` key was dropped from the canonical form, so it was not signed | Low (was Medium) | App |
| Algorithm confusion | `verifySignature` | No algorithm field: verifier always uses Ed25519 `verify(null, …)`; key type checked at load; signature must be 64 bytes | None | Low | App |
| Key substitution | config loaders | Keys come only from local files; the envelope carries no key; same key pair for both directions refused (**F-07**) | Key files are only as safe as the host | Medium | Infra |
| Canonical serialization | `dispatch.ts:95` | Sorted keys, `undefined` dropped, own keys kept (F-01); both sides parse with `JSON.parse` | Numbers such as `-0`/`1e400` are not canonicalised; strict schemas reject non-integers where it matters | Low | App |
| Verification inconsistency | both sides import `canonicalJson` from contracts | Single implementation | — | Low | App |

### 3.2 Replay and duplication

| Threat | Code path | Mitigation | Remaining weakness | Sev. | App / Infra |
|---|---|---|---|---|---|
| Reuse of a valid job | `job-processor.ts:147-149` | In-memory replay cache of accepted `jobId`s until expiry | — | Low | App |
| Replay after Worker Runtime restart | `job-processor.ts:135`, `main.ts` | **F-02 (fixed)**: restart fence refuses any job issued before the process started (+ skew); listening is delayed by 2 × skew so legitimate jobs are never fenced | Relies on clocks within `CLOCK_SKEW_MS` (5 s), the same assumption as expiry | Low (was Medium) | App + Infra (NTP) |
| Replay across instances | — | None | **R-03**: replay cache is per process; two instances with the same audience could each run one copy | Medium | Owner decision / Infra |
| Concurrent duplicate job | `authorize` is synchronous up to `seenJobs.set` | Check-and-set in one event-loop turn; tested with 8 concurrent copies | — | Low | App |
| Replayed / repeated result | `worker-runtime.client.ts` | No result endpoint: results only arrive in the response to the request the worker made; correlation + job hash bind them to that job | — | Low | App |
| Duplicate result for a logical attempt | `execution-control.service.ts:183` | Unique `(executionId, stepId, attempt)`, row lock; identical → ignored; conflicting → not applied, security audit event | — | Low | App (PostgreSQL) |
| Control Plane Worker restart mid-dispatch | Temporal activity retry | Retry uses a new `jobId`, same logical attempt; Execution dedups | Activity may run twice (at-least-once) — activities must stay idempotent | Low | App |

**Delivery semantics are at-least-once execution, exactly-once recording.** No exactly-once execution is claimed.

### 3.3 Expiration and timing

| Threat | Mitigation | Remaining weakness | Sev. |
|---|---|---|---|
| Expired job | `now > expiresAt + 5 s` refused | — | Low |
| Excessive validity | `expiresAt − issuedAt ≤ 60 s` enforced by the runtime (`job-processor.ts:128`), not just the issuer | — | Low |
| Future-dated job | `issuedAt > now + 5 s` refused | — | Low |
| Clock skew | 5 s tolerance | Skew larger than 5 s breaks expiry and the restart fence; hosts need time sync | Medium (Infra) |
| Expiration during execution / TOCTOU | Validity is checked at acceptance only; `core.wait` may run 300 s | By design: the job authorises *starting*; the result still returns in the same request and is bound by correlation | Low |

### 3.4 Worker Runtime isolation

| Threat | Mitigation (implemented) | Remaining weakness | Sev. | App / Infra |
|---|---|---|---|---|---|
| Control-plane / Temporal / DB credentials | **F-05 (fixed)**: launcher passes only 5 runtime settings + OS variables; runtime refuses to start if a control-plane credential is present; environment scrubbed after config load | — | Low | App |
| Unrelated environment variables | Scrubbed (`scrubEnvironment`) | — | Low | App |
| Filesystem outside workspace | **F-04**: Node.js permission model — reads only of runtime code, its dependency closure and its key files; no writes. The first version allowed the whole repository `node_modules`, whose workspace links reached `apps/api/.env` (fixed in the re-review, F-04a) | Permission model is a guard rail, not a sandbox against malicious code; same OS user as other processes in local dev | **High** for production | Infra (R-01) |
| Child processes / workers / add-ons / WASI | Denied by the permission model; activities contain none (static guard test) | Same caveat | Medium | App + Infra |
| Network to internal services | None. Node.js 24 has no network permission | **R-02**: a compromised runtime could reach any network address the host can | **High** for production | Infra |
| Cross-job data leakage / persistent artifacts | Activities are pure functions with no filesystem writes; no shared mutable state besides the replay cache | One process serves every job; a memory-level compromise sees all concurrent jobs | Medium | Infra (per-job sandbox, future) |
| Resource exhaustion | 32 concurrent jobs, 300 KB body, 10 s body deadline (**F-08**), 64 connections, `core.wait` ≤ 300 s | No CPU/memory cgroup limits | Medium | Infra |

No per-job temporary workspace was added: no activity uses the filesystem, and adding one would be speculative. It becomes a requirement before any filesystem-using activity is enabled.

### 3.5 Result integrity

| Threat | Mitigation | Remaining weakness | Sev. |
|---|---|---|---|
| Forged result | Ed25519 with worker-runtime key(s) (`job-envelope.ts:110`) | — | Low |
| Wrong execution / job / step / attempt | Correlation fields + SHA-256 job hash | — | Low |
| Stale result after terminal state | Execution rejects unless RUNNING/CANCELLING and the step is running that attempt (`execution-control.service.ts:207-211`) | — | Low |
| Oversized result | 400 KB streaming cap on the response; 256 KB on output | — | Low |
| Malformed output / control data | Strict per-activity result schema; forbidden keys at any depth | A compromised runtime can return well-formed false data (inherent, ADR-021) | Medium (accepted) |
| Unexpected status transition | Output is data only; the interpreter and Execution decide transitions | — | Low |
| Plaintext transport off-host | **F-09 (fixed)**: production requires `https` for a non-loopback `WORKER_RUNTIME_URL` | The runtime itself binds loopback only; a TLS front end is not designed (R-04) | Medium | 

### 3.6 Secrets

| Threat | Mitigation | Remaining weakness | Sev. |
|---|---|---|---|
| Secrets in logs / errors | Config errors name settings only (tested); runtime errors are fixed codes; dispatch errors in Temporal history are fixed messages | — | Low |
| Secrets in job payloads | Inputs are schema-validated, secret-free activities (ADR-011) | — | Low |
| Hardcoded / weak fallback keys | No key is in the repository; **F-03 (fixed)**: production never falls back to `.secrets/` paths (both processes) | Development keys live in `.secrets/` (git-ignored) | Low |
| Missing rotation | **F-06 (fixed)**: one previous public key per direction accepted; key ids logged | No automated rotation, no key-management service (R-05) | Medium (Infra) |
| Rotation with jobs in flight | Jobs live ≤ 65 s; the previous key covers the overlap | Procedure is manual (runbook §10) | Low |

### 3.7 Availability and abuse

| Threat | Mitigation | Remaining weakness | Sev. |
|---|---|---|---|
| Unbounded execution | Registry timeout + HTTP timeout + Temporal start-to-close + heartbeat | — | Low |
| Queue exhaustion / concurrency | 32 jobs, 503 `BUSY` (retryable) | No global rate limit per execution | Low |
| Excessive retries | Registry `maximumAttempts` (≤ 3) per step | — | Low |
| Malformed requests | Every check returns a stable code; handler errors caught; process does not crash (tests) | — | Low |
| Slow-body connection hold | **F-08 (fixed)**: 10 s body deadline → 408, `maxConnections` 64 | — | Low |
| Worker crash loops | — | Process supervision belongs to the host (R-06) | Medium (Infra) |

## 4. Findings

| Id | Severity (before) | Status | Summary |
|---|---|---|---|
| F-01 | Medium | VERIFIED FIXED (re-review §11) | `canonicalJson` dropped own `__proto__` keys (plain assignment sets the prototype), so the signature did not cover them. Strict schemas rejected such payloads afterwards, so no exploit reached execution, but signature coverage was incomplete and a tampered job consumed the legitimate `jobId`. |
| F-02 | Medium | PARTIALLY MITIGATED (re-review §11) | Replay cache was in memory only; after a Worker Runtime restart a captured job could run again until expiry (≤ 65 s). |
| F-03 | High | VERIFIED FIXED (re-review §11) | Production fell back to local-development key paths (both processes); the Control Plane Worker loaded keys lazily on first dispatch, so a misconfigured worker started and failed every step. |
| F-04 | High | PARTIALLY MITIGATED — the first fix had a link escape, fixed in the re-review (§11) | Worker Runtime ran with full filesystem and child-process access. Now started under the Node.js permission model; production refuses to start without it. OS/container/network isolation remains (R-01, R-02). |
| F-05 | High | VERIFIED FIXED (re-review §11) | Worker Runtime inherited the launcher's whole environment (e.g. `DATABASE_URL` if present). Now minimal environment, refusal on credentials, scrubbed environment. |
| F-06 | Medium | PARTIALLY MITIGATED — application part verified; no automation or KMS (§11) | No key rotation: a key change required a simultaneous restart of both processes. One previous public key per direction is now accepted. |
| F-07 | Medium | VERIFIED FIXED (re-review §11) | Nothing prevented using one key pair for both directions. Both processes now refuse it. |
| F-08 | Medium | VERIFIED FIXED (re-review §11) | `requestTimeout = 0` with no body deadline let slow clients hold connections indefinitely. |
| F-09 | Medium | VERIFIED FIXED (re-review §11) | Production accepted `http://` for a remote Worker Runtime and any URL scheme. |

Code changes per finding:

| Id | Files |
|---|---|
| F-01 | `packages/contracts/src/dispatch.ts` |
| F-02 | `apps/worker-runtime/src/job-processor.ts`, `apps/worker-runtime/src/main.ts` |
| F-03 | `apps/api/src/common/config/config.ts`, `apps/api/src/orchestration/dispatch/dispatch-keys.ts`, `apps/api/src/orchestration/worker/run-control-plane-worker.ts`, `apps/worker-runtime/src/config.ts` |
| F-04 | `apps/worker-runtime/scripts/launch-plan.mjs`, `scripts/start-restricted.mjs`, `src/sandbox.ts`, `src/main.ts`, `package.json` (`start`) |
| F-05 | `apps/worker-runtime/src/config.ts`, `scripts/launch-plan.mjs`, `src/main.ts` |
| F-06 | `job-processor.ts`, `worker-runtime/src/config.ts`, `dispatch-keys.ts`, `job-envelope.ts`, `control-plane.activities.ts` |
| F-07 | `worker-runtime/src/config.ts`, `dispatch-keys.ts` |
| F-08 | `apps/worker-runtime/src/server.ts` |
| F-09 | `apps/api/src/common/config/config.ts` |

## 5. Tests proving the fixes

| Suite | Covers |
|---|---|
| `packages/contracts/src/contracts.test.ts` (canonicalJson) | F-01 canonical coverage, no prototype pollution |
| `apps/worker-runtime/src/security.test.ts` | F-01 tampered job; F-02 restart fence (restart simulated with a new processor and no persistent state), boundary values, 503; F-06 rotation and revocation; F-03/F-05/F-07 config fail-closed (forbidden variables named without values, production key paths, strict port parsing, malformed/RSA keys without echo, same-pair refusal, scrubbing); F-04 restriction check; static guard on activities; concurrent duplicate job runs once; F-08 body deadline; error bodies without echoes |
| `apps/worker-runtime/src/isolation.test.ts` | Real process started with the restricted launch plan: permission model on; only runtime settings in the environment; own key readable; control-plane private key and the API directory **not** readable; writes, child processes and worker threads denied |
| `apps/worker-runtime/src/worker-runtime.test.ts` (existing) | Signature, audience, protocol, expiry, validity window, replay, Registry, input, HTTP limits |
| `apps/api/src/orchestration/dispatch/dispatch-security.test.ts` | F-01 tampered result; F-06 rotation/revocation/empty list/cross-direction; F-03/F-07 key loading; F-09 transport configuration |
| `apps/api/src/orchestration/dispatch/dispatch.test.ts` (existing + 1 case) | §4.5 verification order; transient vs permanent rejections incl. `JOB_PREDATES_RUNTIME` |
| `apps/api/test/execution/execution-control.int.test.ts` (existing, real PostgreSQL) | Identical / conflicting duplicate results; concurrent delivery exactly once; stale attempts; result during CANCELLING |
| `apps/api/test/orchestration/interpreter.int.test.ts` (existing, real PostgreSQL + Temporal) | End-to-end dispatch, retries, cancellation |

## 6. Remaining risks

| Id | Risk | Why not fixed here | Next action |
|---|---|---|---|
| R-01 | No OS/container isolation of the Worker Runtime; in local development it shares the OS user with the Control Plane Worker and can be attacked at OS level | Needs a host or container platform; none exists under $0 / no VPS | Dedicated OS user or container (read-only root, dropped capabilities, no privilege, CPU/memory/pids limits) once hosting is decided |
| R-02 | No network egress restriction | Node.js 24 has no network permission; needs firewall / network policy | Egress deny-by-default at the host or network layer (ADR-021 open point 5) |
| R-03 | Replay cache is per process | Sharing it needs a store the runtime could reach, which conflicts with "no credentials" | Run exactly one runtime instance per audience; or per-instance audience (ADR-025 option) |
| R-04 | Runtime binds loopback only; no TLS termination designed | Hosting not decided | TLS front end on a private network |
| R-05 | Keys are files; no key-management service | $0 constraint | Secret files from the platform's secret store; manual rotation per runbook |
| R-06 | Process supervision, crash-loop handling | Hosting not decided | Platform restart policy with backoff |
| R-07 | Well-formed but false results from a compromised runtime | Inherent to the design (ADR-021 Limitations) | Human approval for risky steps (already enforced) |
| R-08 | Clock skew > 5 s weakens expiry and the restart fence | Needs host time sync | NTP on every host |

## 7. Infrastructure dependencies

Production cannot satisfy the trust boundary from application code alone. It needs: an always-on host for the Control Plane Worker and a separate one (or container) for the Worker Runtime, a private network with TLS between them, egress filtering for the runtime, platform secret files for the four key files, time synchronisation, and process supervision. None is available under the current $0 / no-VPS constraints (`docs/DEPLOYMENT_ARCHITECTURE.md`).

## 8. Production security acceptance checklist

| Item | Status | Reason / next action |
|---|---|---|
| Job authenticity | PASS | Ed25519, verified before any field is used; unit + HTTP tests |
| Job integrity | PASS | Canonical form covers every key (F-01); tamper tests on both sides |
| Key storage | BLOCKED | Files only; production secret store depends on hosting (R-05) |
| Key rotation | PARTIAL | Previous-key acceptance implemented and tested; no automation or KMS (R-05); procedure is manual |
| Job expiration | PASS | Window, expiry and future-date checks enforced by the verifier; tests incl. boundaries |
| Durable replay protection | PARTIAL | Restart-safe without persistence (F-02, tested); not shared across instances (R-03); depends on clock sync (R-08) |
| Duplicate execution prevention | PARTIAL | A `jobId` runs at most once per process (tested concurrently); a logical attempt can run more than once after a lost response (at-least-once by design; activities idempotent) |
| Result authenticity | PASS | Ed25519 with runtime key(s); tests |
| Result association | PASS | Correlation + job hash; tests |
| Worker Runtime credential separation | PASS (application) | Minimal environment and refusal tested on a real process. Infrastructure must still not mount other secrets (R-01) |
| OS/container isolation | FAIL | Not available (R-01); next action: hosting decision, then container/user isolation |
| Filesystem isolation | PARTIAL | Node permission model tested on a real process; not a security sandbox (R-01) |
| Network isolation | FAIL | None (R-02) |
| Resource limits | PARTIAL | Application limits tested (concurrency, sizes, deadlines, timeouts); no CPU/memory limits (R-01) |
| Secret redaction | PASS | Config and key errors never echo values (tests); fixed error codes |
| Production configuration validation | PASS | Both processes fail closed on missing/invalid keys, credentials in the runtime environment, plaintext remote runtime, missing restrictions (tests). The restriction check detects a missing permission model and whole-scope grants (`fs.read`, `fs.write`, child, worker, add-on, WASI), not extra path-scoped grants of a launch that bypasses `npm run start` |
| Audit integrity | PARTIAL | Application-level append-only audit with security events for invalid and conflicting results (tests); no database-level immutability or external log shipping |
| Cancellation and timeout safety | PASS | Existing interpreter and Execution integration tests (CANCELLING, timeouts) |
| Recovery after process restart | PARTIAL | Runtime restart: fence (tested). Control Plane Worker restart: Temporal retry + Execution dedup (existing tests). Not exercised against hosted infrastructure |
| Recovery after infrastructure failure | BLOCKED | No hosted infrastructure to test; reconciliation (ADR-023, Proposed) covers lost workflows locally |

## 9. Production acceptance criteria (minimum)

1. Every FAIL above resolved and every BLOCKED item either resolved or explicitly risk-accepted by the owner.
2. ADR-025 accepted or replaced by the owner.
3. Worker Runtime on its own host or container, with its own OS user, no other secrets mounted, egress denied by default.
4. TLS between the Control Plane Worker and the Worker Runtime on a private network.
5. Key files supplied by the platform secret store; rotation rehearsed once with the previous-key procedure.
6. Exactly one Worker Runtime instance per audience (until R-03 is addressed).
7. Full CI green on the release commit, including the security suites above.

## 10. Production readiness statement

ForgeOps is **not production-ready**. The application-level trust boundary is substantially hardened and tested, but OS/container isolation, network isolation and hosting remain open, and they cannot be solved in application code.

## 11. Independent re-review (2026-12-05)

Every finding was re-checked against the code and, where possible, against a **real process** started with the real launcher (`npm run start -w @forgeops/worker-runtime`, Node.js 24.23.0, Windows 11). Earlier "Fixed" claims were not carried over without evidence.

### 11.1 Defects found and fixed in the re-review

| Id | Severity | Defect | Evidence | Fix | Test |
|---|---|---|---|---|---|
| F-04a | **High** | The restricted runtime could read `apps/api/.env` (with `DATABASE_URL`), the API and web sources: the read allowlist contained the repository `node_modules`, npm workspaces link `@forgeops/api` and `@forgeops/web` there, and the Node.js permission model follows links (documented Node.js limitation). | Real process under the old launch plan read `node_modules/@forgeops/api/.env` (675 bytes, contains `DATABASE_URL`) while `apps/api/.env` directly was `ERR_ACCESS_DENIED`. | `launch-plan.mjs`: allow only the runtime dependency closure (`dependencies` of the app, then of each package, resolved like Node), plus the non-existent lookup candidates Node probes; refuse the launch if any allowed directory contains a link outside the allowlist. | `isolation.test.ts`: reads through workspace links and of the repository root are `ERR_ACCESS_DENIED`; the allowlist never contains the repository `node_modules`; a junction escaping the allowlist refuses the launch. |
| F-04b | Medium | The start-up restriction check did not check `fs.read`, so `--permission --allow-fs-read=*` counted as "restricted"; `inspector` was not checked either. | `process.permission.has('fs.read')` is `true` with `--allow-fs-read=*`, `false` with path grants (probed on Node 24.23.0). | `sandbox.ts`: `fs.read` and `inspector` added to the scopes that must be denied. `net` is deliberately not checked: Node.js 24 returns `false` for it although the network is **not** restricted. Final review (2026-12-05): Node.js 24 returns `false` for every unknown scope and has no flag that grants `inspector`, so the `inspector` entry never fails; the inspector is denied by the permission model itself (`inspector.open()` → `ERR_ACCESS_DENIED`, probed on 24.23.0). Path-scoped grants (`--allow-fs-read=<dir>`, `--allow-fs-write=<dir>`) are not detected by the check. | `security.test.ts` (F-04 restriction check). |
| R-03a | Medium | Nothing prevented a second Worker Runtime instance; on the same port it crashed with a raw stack trace after ~10 s, on another port it ran alongside the first and a captured job could run once in each. | Real processes: second instance on another port served `/healthz` 200 next to the first. | `instance-lock.ts`: host-local lock on loopback TCP port 4101 taken before anything else; held by the kernel (released on exit or crash, no stale file, no PID reuse, atomic bind). `main.ts`: listen errors end the process with the error code only. | `security.test.ts` (lock exclusive, released, race of 6 concurrent starts → exactly one). Real processes: second start refused in ~0.4 s on the same or another port; start after `SIGKILL` succeeds. |
| F-01b | Low | `canonicalJson` turned class instances (`Date`, `Map`) into `{}` while `JSON.stringify` sends something else, so a signer could sign a form other than the one it transmits (fails closed at the verifier, but hides bugs). | Code reading. | Non-plain objects throw `TypeError`. | `contracts.test.ts`. |
| F-09b | Low | `WORKER_RUNTIME_URL` could carry userinfo; `NODE_TLS_REJECT_UNAUTHORIZED=0` would silently disable certificate checks for the https requirement. | Code reading. | URL with credentials refused in every mode; production refuses `NODE_TLS_REJECT_UNAUTHORIZED=0`. | `dispatch-security.test.ts`. |

### 11.2 Verified status per finding

| Id | Verified status | Evidence (code) | Evidence (tests / runs) | Remaining limitation |
|---|---|---|---|---|
| F-01 | VERIFIED FIXED | `packages/contracts/src/dispatch.ts` `canonicalJson`: `Object.fromEntries`, own keys incl. `__proto__`, non-plain objects refused | `contracts.test.ts`: `__proto__`, `constructor`/`prototype` at depth, arrays, nulls, unicode and lone surrogates, numbers, duplicate keys, round-trip after JSON transport; tamper tests on both sides | Both sides must keep using the shared implementation |
| F-02 | PARTIALLY MITIGATED | `job-processor.ts` fence (`issuedAt <= startedAt + skew` → 503), synchronous check-and-set of `jobId`; `main.ts` listens after 2 × skew | Unit boundary tests; HTTP: 8 concurrent copies → one 200, seven 409; **real process**: job → 200, same job → 409, `SIGKILL` + restart, same job (age 10.9 s, inside its TTL) → 503 `JOB_PREDATES_RUNTIME` | Per process, not distributed; depends on clocks within 5 s; one instance only (host-local lock, other hosts undetected) |
| F-03 | VERIFIED FIXED | `dispatch-keys.ts`, `worker-runtime/src/config.ts`: no default path in production; empty value refused (`min(1)` / trim); Ed25519 only; Control Plane Worker loads keys before polling Temporal | Unit tests; **real process**: production without key paths exits 1 with `CONTROL_PLANE_PUBLIC_KEY_PATH is required in production` | `NODE_ENV` defaults to `development`: a deployment that forgets `NODE_ENV=production` gets development defaults (true for every production check, not only keys) |
| F-04 | PARTIALLY MITIGATED | `launch-plan.mjs`, `sandbox.ts`, `main.ts` | **Real process**: own key readable; Control Plane private key, API directory, API through workspace link, repository root, `.git`, `../` traversal → `ERR_ACCESS_DENIED`; write, child process, worker thread denied; production without the permission model exits 1 | Node.js enforces reads/writes/child/worker/addon/WASI/inspector; **nothing** enforces network access, CPU/memory, or protects against native-code or Node.js vulnerabilities; same OS user as other processes locally |
| F-05 | VERIFIED FIXED | Launcher allowlist (5 runtime settings + OS variables); runtime refusal; `scrubEnvironment` | **Real process**: `DATABASE_URL`, `SESSION_SECRET`, `GITHUB_TOKEN` in the parent are absent in the child; secrets not in command-line arguments; `node dist/main.js` with `DATABASE_URL` exits 1 naming the variable, not the value | On Windows libuv adds `USERNAME`, `USERPROFILE` and similar to every child; the runtime deletes them at start-up. On Linux `/proc/self/environ` keeps the initial environment, but reading it is denied by the permission model |
| F-06 | PARTIALLY MITIGATED | Active + one previous key per direction; key ids logged | Unit tests: active/previous accepted, removed key and unknown key rejected, empty list rejected, cross-direction rejected | Manual procedure only; revocation needs a restart; a mismatch fails steps permanently (`401 INVALID_SIGNATURE`) or after execution (`dispatch.invalid_result`) — runbook §10 now states the order |
| F-07 | VERIFIED FIXED | Both loaders compare key ids across directions and between active/previous | Unit tests; **real process**: runtime with the same key pair for both directions exits 1 | Detects identical key material only, not two different keys held by the same party |
| F-08 | VERIFIED FIXED | `server.ts`: body deadline, 300 KB cap, `maxConnections` 64, `headersTimeout`, 32 concurrent jobs | HTTP tests: slow body → 408; client disconnect mid-body → no unhandled rejection, server keeps serving; malformed `Content-Length` → 400 (Node parser); chunked > limit → 413; 65th socket refused while 64 are open | No per-client rate limit (the runtime listens on loopback only) |
| F-09 | VERIFIED FIXED | `config.ts` (https off loopback in production, http(s) only, no userinfo, TLS verification not disabled); `worker-runtime.client.ts` uses `redirect: 'error'` and default TLS verification | Unit tests incl. a real HTTP 307 to a second server: dispatch fails as a transport error and the second server receives **nothing** | TLS termination for a networked runtime is not designed (R-04) |

### 11.3 Result recording (verified on real PostgreSQL)

`ExecutionControlService.recordStepResult` runs in one transaction: `SELECT … FOR UPDATE` on the execution row, lookup of `(executionId, stepId, attempt)`, classification of a duplicate by result hash, refusal unless the execution is `RUNNING`/`CANCELLING` and the step is running that attempt, then insert under the unique index `execution_step_results_key_uq`. Tests added in the re-review (`apps/api/test/execution/execution-control.int.test.ts`): concurrent **conflicting** deliveries record exactly one and audit the others; a first result after the execution became terminal is refused and nothing is stored; a result for another execution or an unknown one is refused; the unique index refuses a second row even when application code is bypassed (`23505`). Existing tests cover identical/conflicting duplicates, concurrent identical deliveries, stale attempts and `CANCELLING`.

Semantics: **activities execute at least once** (a lost response or a Control Plane Worker crash after recording leads to another try with a new `jobId`); **results are recorded exactly once per logical attempt**, enforced by the row lock and the unique index; later deliveries are classified as identical or conflicting and never change the stored result. A rolled-back transaction stores nothing, so the Temporal retry records normally. Exactly-once **execution** is not claimed.

### 11.4 Validation (local, Node.js 24.23.0, 2026-12-05)

| Check | Result |
|---|---|
| `npm run lint`, `npm run typecheck`, `npm run build` | exit 0 |
| Contracts / Worker Runtime / Web unit tests | 26 / 79 / 60 passed |
| API unit tests | 13 files, 127 passed |
| API integration (Testcontainers PostgreSQL 16 + ephemeral Temporal, incl. migrations) | 16 files, 284 passed |
| Full-stack smoke (`scripts/e2e-smoke.mjs`) against Temporal CLI 1.10.1, PostgreSQL 16, Control Plane Worker, API, Vite and the Worker Runtime started through the **restricted launcher** | all checks passed |
| Playwright E2E (Chromium) | 13 passed, 0 skipped |
| Real-process launcher scenarios (startup, missing/invalid config, forbidden credentials, file/child/worker access, second instance, crash + restart, replay after restart) | as described in §11.1–§11.2 |

The local full stack used throwaway state (a disposable database container and a temporary configuration file, deleted afterwards). The Temporal CLI binary already present on the machine was used after its archive was matched against the SHA-256 digest of the official v1.10.1 release asset. CI has not run these changes: nothing was pushed. CI runs the same suites, and its full-stack job starts the runtime with `npm run start` (the restricted launcher).

## 12. Owner decision brief for ADR-025 (Proposed)

ADR-025 stays **Proposed**. Nothing below is decided.

**Decision A — restart fence.** Provides: a job captured before a Worker Runtime (re)start can never run in the new process, without the untrusted runtime writing any state. Does not provide: protection across instances, or with clocks more than 5 s apart. Multiple instances are unsupported because each has its own replay cache; a captured job could run once per instance. Distributed replay protection would need either a per-instance audience in the signed job (protocol change; the Control Plane must know which instance it sends to) or a shared store the runtime can write to (conflicts with "no credentials in the runtime"). Cost of the fence: ~10 s before a restarted runtime accepts jobs.

**Decision B — key rotation.** One previous public key per direction; rotation and revocation are manual configuration changes plus restarts, in a fixed order (runbook §10). No automation, no KMS, no envelope key id. Production needs the four key files from a platform secret store and a rehearsed rotation.

**Decision C — restricted launcher.** Node.js permission model: denies file reads outside the allowlist, all writes, child processes, worker threads, add-ons, WASI and the inspector. It is a guard rail: it does not restrict the network, CPU or memory, and Node.js documents that it does not protect against malicious code. It is not equivalent to OS/container isolation. Operationally: `npm run start` is the only supported start command; the allowlist is derived from `package.json` dependencies, so a new runtime dependency is picked up automatically and a link escaping the allowlist stops the launch.

**Decision D — production isolation (not selected here).** Options, without provider prices (none verified):

| Option | Security boundary | Operational complexity | Cost implication | Network isolation | Secret separation | Monitoring / recovery |
|---|---|---|---|---|---|---|
| 1. Dedicated OS user + restricted filesystem on a shared host | Kernel user separation; file permissions | Low–medium | Needs an always-on host (conflicts with no-VPS) | Host firewall per user (e.g. owner-match rules) | Separate secret files readable only by that user | Host process supervisor |
| 2. Rootless container, dropped capabilities, read-only root, CPU/memory/pids limits | Namespaces + cgroups + seccomp | Medium | Needs a container host or platform | Network policy / no default egress | Only the runtime's two key files mounted | Platform restart policy, health checks |
| 3. Dedicated isolated Worker Runtime host | Separate machine | Medium–high | A second always-on host | Private network, egress deny by default | Physically separate | Separate monitoring |
| 4. Stronger sandbox (gVisor, Firecracker-class microVM) | User-space kernel or hardware virtualisation | High | Specialised platform | As 2/3 | As 2/3 | As 2/3 |

Achievable locally (done): credential separation, minimal environment, permission-model guard rail, single-instance lock per host, restart fence, fail-closed configuration. Requires infrastructure: OS/container isolation, egress filtering, resource limits, TLS on a private network, secret store, time sync, supervision, and a one-replica guarantee. Under the current $0 / no-VPS constraint none of options 1–4 is available; the owner has not relaxed that constraint.

### 12.1 Updated production security checklist

| Security area | Status | Evidence | Remaining action |
|---|---|---|---|
| Job authenticity | PASS | Ed25519 verified before any field is used; unit, HTTP and real-process tests | — |
| Job integrity | PASS | Signature over canonical JSON covering every key; tamper tests both sides | — |
| Canonical serialization | PASS | Edge-case tests (§11.2 F-01); single shared implementation | — |
| Key storage | BLOCKED | Files only | Platform secret store (hosting) |
| Key rotation | PARTIAL | Previous-key acceptance tested | Rehearse; consider automation |
| Job expiration | PASS | Window/expiry/future checks with boundary tests | NTP in production |
| Replay protection | PARTIAL | Per-process cache + fence, real-process restart test | Owner decision A; clock sync |
| Multi-instance safety | PARTIAL | Host-local lock tested on real processes | One replica enforced by the platform |
| Result idempotency | PASS | Row lock + unique index; real PostgreSQL tests incl. bypassing the service | — |
| Worker credentials | PASS (application) | Real-process environment test | Infrastructure must mount no other secrets |
| Filesystem isolation | PARTIAL | Permission model incl. link escape, real process | OS user / container (R-01) |
| Process isolation | FAIL | Same OS user as the control plane locally; permission model only | OS user / container (R-01) |
| Network isolation | FAIL | None (Node.js 24 has no network permission) | Egress filtering (R-02) |
| Resource limits | PARTIAL | Application limits tested | CPU/memory/pids limits (R-01) |
| Secret redaction | PASS | Config/key/runtime errors without values (tests) | — |
| Production configuration | PASS | Fail-closed on keys, credentials, plaintext remote runtime, TLS off, missing restrictions (tests, real process) | Set `NODE_ENV=production` |
| Cancellation safety | PASS | Existing interpreter and Execution integration tests | — |
| Restart recovery | PARTIAL | Runtime restart (real process), Control Plane Worker retry + dedup (tests) | Hosted supervision (R-06) |
| Audit integrity | PARTIAL | Application-level append-only audit, security events tested | Database-level immutability / external shipping |
