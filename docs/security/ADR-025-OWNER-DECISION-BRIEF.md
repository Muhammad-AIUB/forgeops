# ADR-025 — Owner Decision Brief (final review, 2026-12-05)

ADR-025 stays **Proposed**. This brief asks for four separate decisions. Approving one does not approve another: the
changes can be committed without accepting ADR-025, and ADR-025 can be accepted without choosing production
infrastructure.

Evidence: `docs/security/ADR-021-SECURITY-ASSESSMENT.md` §11–§12, the final review below, and the test runs listed in
§6. **Status:** the security work is committed as `86b93d3` (code) and `446686f` (documentation) on
`chore/production-deployment-readiness`. The post-commit review fixes C-1–C-3 (assessment §13) are in the two commits
that follow `446686f`. An independent review of those commits (assessment §14) found one Medium safety gap (Medium-1);
its fix is `ccad011` (documentation in the commit that follows it).
*(Historical: when this brief was first written, nothing had been committed; after the post-commit review the commits
were local only, not pushed, and CI had not run on them.)*
**Current state (recorded 2026-12-06):** all of these commits are pushed in PR #3. CI run `47445738217` (workflow CI,
event `pull_request`, head `003c2793c77b81bcd210b7c18fd351ab89c7c610`) completed with conclusion `success`; all four
jobs passed: Lint (ESLint), Typecheck and unit tests, API integration tests, and Full-stack smoke and browser E2E.
ADR-025 is still **Proposed** and is not accepted by the implementation being pushed or by a passing CI run; the
decisions and limitations in this brief remain open for the owner.

## Decision 1 — Accept ADR-025?

**What would be accepted:** four application-level decisions, as implemented in commit `86b93d3` on
`chore/production-deployment-readiness` together with the post-commit review fixes (assessment §13):

1. **Restart fence.** The Worker Runtime refuses (`503 JOB_PREDATES_RUNTIME`) every job whose `issuedAt` is at or
   before its start time + 5 s, and starts listening only after start + 10 s. The Control Plane Worker retries a
   fenced or unconnectable dispatch with a new `jobId` for about 60 s (6 Temporal tries; C-1); a longer outage fails
   the step, and the execution must be started again.
2. **Key rotation with one previous public key per direction.** Manual, by configuration and restarts. No KMS, no
   automation, no key id in the envelope.
3. **Restricted launch.** `npm run start -w @forgeops/worker-runtime` gives the runtime a minimal environment and
   runs it under the Node.js permission model (reads limited to its code, dependency closure and key files; no
   writes, child processes, worker threads, add-ons, WASI; inspector denied by Node itself). Production refuses to
   start without the permission model.
4. **Fail-closed production configuration.** No development key paths in production; Control Plane Worker checks
   its keys before polling Temporal; one key pair for both directions refused; `https` required for a non-loopback
   Worker Runtime in production; `NODE_TLS_REJECT_UNAUTHORIZED=0` refused in production.

Plus the host-local single-instance lock (Decision 2).

**What acceptance does NOT mean:**

- not production-ready (OS/container isolation, egress filtering, resource limits, TLS between hosts, a secret store
  and supervision are all missing — Decision 3);
- not distributed or durable replay protection: the replay cache is in memory, per process;
- not multi-instance support: exactly one Worker Runtime may run;
- not exactly-once execution: activities run **at least once**; results are **recorded exactly once per logical
  attempt** (row lock + unique index, tested on real PostgreSQL);
- not a sandbox: the Node.js permission model is a guard rail against buggy code, not a boundary against malicious
  code, and it does not restrict the network.

### What the restart fence guarantees

- **Normal restart and crash behave the same:** the new process has an empty replay cache, but any job issued before
  it started (by the Control Plane clock, within 5 s) is refused. A job captured from the old process cannot run
  again in the new one. Verified on a real process (accept → `SIGKILL` → restart → same job `503`).
- **Expired jobs** are refused by expiry (`403 JOB_EXPIRED`, TTL ~60 s + 5 s skew) before the fence is checked.
- **Pre-runtime jobs** that were never accepted anywhere are also refused; Temporal retries them with a fresh
  `jobId`. Cost: ~10 s after each runtime start in which dispatches fail transiently.

### What it does not guarantee

- **Clock dependence.** It assumes the Control Plane and Worker Runtime clocks are within 5 s, and that the runtime
  host's clock does not step backwards between two process lifetimes (an unexpired job issued "after" a start time
  that moved back would be accepted again). NTP is required.
- **Per process only.** Two runtime processes that trust the same key each have their own cache, so a captured job
  can run once in each. This is why it is not distributed replay protection: no state is shared, and by design the
  untrusted runtime holds no credential for a shared store.
- **Boundary:** at exactly 5 s of skew, a job issued in the first instant after the runtime starts listening is
  fenced (and retried). With more than 5 s of skew, more legitimate jobs are fenced (transient failures, never
  silent acceptance).

**What multi-instance safety would need** (not proposed now): either a per-instance audience inside the signed job
(protocol change: the Control Plane must address a specific instance and each instance must accept only its own
audience), or a shared replay store the runtime can write to (conflicts with ADR-021's credential-free runtime).

## Decision 2 — Is the host-local lock on loopback port 4101 an acceptable MVP constraint?

Final review of `apps/worker-runtime/src/instance-lock.ts` (questions from the review brief):

| # | Question | Finding |
|---|---|---|
| 1 | Loopback only? | Yes: `127.0.0.1:4101`. Anything that connects is disconnected; no data is served. |
| 2 | Atomic? | Yes: the kernel's bind/listen. In-process race test (6 concurrent → 1 wins) and real processes. |
| 3 | Released on crash? | Yes: the OS closes the socket when the process dies. Real process: forced kill, then a new start succeeds. |
| 4 | Second instance fails closed? | Yes: `main()` awaits the lock before creating the processor or listening; failure → exit 1. |
| 5 | Second instance on a different `WORKER_RUNTIME_PORT`? | Still refused: the lock port is independent of the service port. |
| 6 | Can an unrelated local process pre-bind 4101? | **Yes.** Any local process or user can bind an unprivileged loopback port; the runtime then refuses to start. Availability risk only (fail closed), never two instances. |
| 7 | Two OS users on one machine? | Linux/macOS: the second bind of the same address fails for any user, so the lock holds across users; equally, any user can block it (row 6). Windows: same for ordinary binds; a deliberately hostile process can use `SO_REUSEADDR` port sharing (not tested here) — such a process already defeats the single-user local setup. |
| 8 | OS differences? | Same observable behaviour on Windows (tested locally) and Linux (CI will exercise the launcher; the lock itself is covered by unit tests there). Each container has its own network namespace, so two containers do **not** see each other's lock (except with host networking). |
| 9 | Configurable? | Fixed on purpose: a configurable lock port would let two instances use different lock ports. Setting `WORKER_RUNTIME_PORT=4101` makes the runtime fail to listen (exit 1, ~10 s after start): safe, slightly confusing. |
| 10 | Failure message? | Names host and port only, says another instance or program holds it; no values or stack traces. |
| 11 | Can start-up proceed without the lock? | No. Any error rejects the promise; the top-level `catch` exits 1. |
| 12 | Released on normal shutdown? | Yes, by process exit (it is not closed explicitly; nothing else needs it). |

**It protects against:** a second Worker Runtime started by mistake on the same host or in the same container (any
port). **It does not protect against:** instances on other hosts, in other containers or pods, or a platform that
runs two replicas. Production must run exactly one replica; that is a deployment rule the application cannot check.

**If port 4101 is occupied:** the runtime refuses to start with "holds the instance lock on 127.0.0.1:4101". Find the
holder (`netstat -ano | findstr :4101` on Windows, `ss -ltnp 'sport = :4101'` on Linux); stop it if it is a stale
runtime, or move the other program.

## Decision 3 — Production isolation (not selected here)

Every option below needs an always-on machine or container platform. The current constraint — **$0, no VPS** — rules
all of them out for production; choosing any of them means relaxing it. No prices are given (none were verified), and
no provider is chosen. It has not been shown that any free provider can run Temporal and both workers reliably.

| | A. Dedicated OS user | B. Rootless container | C. Dedicated runtime host | D. gVisor / microVM |
|---|---|---|---|---|
| Boundary added | Kernel user separation, file ownership | Namespaces, cgroups, seccomp, dropped capabilities, non-root, read-only root | Separate machine | User-space kernel (gVisor) or hardware virtualisation (microVM) |
| Filesystem | `0600` key files owned by that user; no read on other apps' secrets | Only the runtime's two key files mounted read-only; per-job scratch `tmpfs` if ever needed | Nothing else on the machine | As B/C |
| Environment / secrets | Separate service unit and env | Only mounted secrets | Physically separate | As B/C |
| Network egress | Host firewall owner-match rules (Linux) | Network policy, no default egress | Private network, egress deny by default, TLS to the Control Plane | As B/C |
| CPU / memory | systemd/cgroup limits | Container limits (CPU, memory, pids) | Machine size + limits | As B/C |
| Residual risk | Kernel and local privilege escalation; same host as the control plane | Container escape via kernel bugs | Network path and TLS configuration | Lowest; platform complexity |
| Complexity | Low–medium | Medium | Medium–high (two hosts, private network, monitoring) | High; needs a platform that supports it |
| Works under $0 / no VPS? | No (needs an always-on host) | No (needs a container host) | No (needs a second host) | No |

D is excessive for the MVP unless untrusted third-party activity code is introduced. The activity allowlist is
currently fixed and credential-free.

## Decision 4 — Commit authorization

**Granted and done:** the owner authorized two local commits, created as `86b93d3` (code) and `446686f`
(documentation). `ARCHITECTURE_DECISIONS.md` (untracked, dated 2026-11-29, predates this work) was left uncommitted
and untouched. No database migration is included or needed.

The post-commit review fixes (C-1–C-3) were authorized separately and committed after `446686f`. *(Historical: at that
time pushing still needed its own decision. The commits have since been pushed in PR #3; see the status at the top.)*

## Key rotation runbook (manual; nothing is automated)

Settings (actual names in the code):

| Component | Signs with | Verifies with |
|---|---|---|
| Control Plane Worker (`apps/api`) | `DISPATCH_PRIVATE_KEY_PATH` | `WORKER_RUNTIME_PUBLIC_KEY_PATH`, optional `WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH` |
| Worker Runtime | `WORKER_RUNTIME_PRIVATE_KEY_PATH` | `CONTROL_PLANE_PUBLIC_KEY_PATH`, optional `CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH` |

1. **Pre-checks.** Both processes healthy; note the current key ids in both start-up logs (`Dispatch keys loaded
   (control plane <id>, worker runtime <id>)`, `Worker Runtime starting (… control-plane keys <id>, runtime key
   <id> …)`); no previous-key setting is set; clocks in sync.
2. **Generate** a new Ed25519 pair per direction being rotated, as PEM files supplied by the platform's secret
   mechanism (`npm run keys:generate` is for local development only). Never reuse a pair across directions — both
   processes refuse it.
3. **Rotate the job-signing (Control Plane) key:**
   1. Worker Runtime: `CONTROL_PLANE_PUBLIC_KEY_PATH=<new public>`, `CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH=<old
      public>`; restart (≈10 s fence; dispatches retry for about 60 s, then fail).
   2. Control Plane Worker: `DISPATCH_PRIVATE_KEY_PATH=<new private>`; restart.
   3. Wait at least 2 minutes (job TTL ≈ 65 s), then remove `CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH` and restart the
      runtime. The old key is now revoked.
4. **Rotate the result-signing (Worker Runtime) key:**
   1. Control Plane Worker: `WORKER_RUNTIME_PUBLIC_KEY_PATH=<new public>`,
      `WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH=<old public>`; restart.
   2. Worker Runtime: `WORKER_RUNTIME_PRIVATE_KEY_PATH=<new private>`; restart.
   3. Remove `WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH`; restart the Control Plane Worker. Revoked.
5. **Restarts and in-flight jobs.** Restart one process at a time and wait until it is healthy before the next
   step. Jobs signed with the old key stay valid during the overlap. While the runtime restarts, dispatches fail as
   "not ready" (the job did not run) and Temporal retries them with a new `jobId` for about 60 s; a restart longer
   than that fails those steps (`INFRASTRUCTURE … no tries left`) and their executions must be started again. A job
   running on the runtime when it stops is lost; its dispatch is retried only within the activity's Registry
   `maximumAttempts` (it may have run: at-least-once). A key-mismatch failure is permanent and is never retried.
6. **Validate.** Key ids in both logs match the new pairs; run one execution end to end; no `401 INVALID_SIGNATURE`
   and no `dispatch.invalid_result` audit events.
7. **Retire** the old private key files from the secret store once both previous-key settings are gone.
8. **Emergency revocation** (suspected key compromise): no overlap. Stop the Control Plane Worker first (pending
   activities wait in Temporal), install new key files on both sides, start the Worker Runtime, then the Control Plane
   Worker. Steps in flight at the stop may fail or run again and may need a re-run.

**Reversed order = failure, not retry.** If the signing side switches before the verifying side trusts the new key:
job direction → `401 INVALID_SIGNATURE`, treated as **permanent**, the step fails; result direction → the activity
has **already run**, the result is refused, a `dispatch.invalid_result` security event is recorded and the step fails.
**Recovery from a mismatch:** restore the previous configuration on the side that was switched, restart it, confirm the
key ids, re-run the failed steps, then repeat the sequence in order. A previous-key setting that names the active key,
or the other direction's key, stops the process at start-up.

## CI handoff (for the first authorized push)

- Workflow: `.github/workflows/ci.yml` (`pull_request` event; pushing `chore/production-deployment-readiness`
  updates PR #3, which is stacked on PR #2). Node.js from `.nvmrc` = **24.23.0**.
- Required jobs: `Lint (ESLint)`, `Typecheck and unit tests` (contracts, Worker Runtime incl. `security.test.ts` and
  `isolation.test.ts` — real restricted launches — web, API unit incl. `dispatch-security.test.ts`), `API integration
  tests` (Testcontainers PostgreSQL + Temporal, incl. the result-recording tests), `Full-stack smoke and browser E2E`
  (starts the runtime with `npm run start -w @forgeops/worker-runtime` — the restricted launcher, not
  `start:unrestricted` — then smoke and Playwright).
- Expected local baseline: contracts 26, Worker Runtime 79, web 60, API unit 127, API integration 284 (16 files,
  includes the 4 result-recording tests), Playwright 13 (not re-run in the final review). With the
  post-commit review fixes (assessment §13): API unit 178 (15 files), API integration 290 (17 files, includes
  `dispatch-restart.int.test.ts`); smoke and Playwright not re-run locally.
- Artifacts: stack logs (incl. `worker-runtime.log`) and Playwright results are uploaded only if `full-stack` fails.
- **If the launcher behaves differently on Linux:** check `worker-runtime.log` for `Refusing to launch: … links outside
  the Worker Runtime read allowlist` (npm workspace symlinks on Linux are symlinks, not junctions — compare
  `isolation.test.ts`), `Runtime dependency … is not installed`, `ERR_ACCESS_DENIED` on a module path (a lookup path
  the plan did not allow), and `restricted true` in the start line. Paths are case-sensitive on Linux.
- **If Windows differs from CI:** junction vs symlink handling, drive-letter and case normalization of
  `--allow-fs-read` paths, and the extra variables libuv adds on Windows (removed at start-up).

## Open items recorded by the final review

- The start-up restriction check cannot see extra path-scoped `--allow-fs-read` / `--allow-fs-write` grants of a
  launch that bypasses `npm run start`, and its `inspector` entry never fails on Node.js 24 (the inspector is still
  denied by Node). Use only `npm run start` in production.
- `NODE_ENV` defaults to `development`; a production deployment that forgets `NODE_ENV=production` gets development
  behaviour for every check.
- Post-commit review residual (C-1): a dispatch try that Temporal itself times out (Control Plane Worker crash,
  heartbeat timeout) is retried up to the plan's try limit (6), because the activity cannot see why the previous try
  ended; in that rare case a step can run up to 6 times instead of 3 (at-least-once, as before).
- Independent review (assessment §14): Medium-1 (a verified result that could not be recorded was retried up to 6 times
  instead of the Registry's 3 or 2) and its hang gap (a database write that hung for more than 30 s ended through
  Temporal's heartbeat timeout) are fixed in `ccad011` (not pushed when this was written; now pushed in PR #3). No shared database setting changed. Open: Medium-2 ("not ready" tries use up
  Temporal try numbers, so a job that runs after a restart may get fewer retries; safe direction), Low-1 (two socket
  codes can follow delivery), Low-2 (unsigned 503 answers on plain http).
