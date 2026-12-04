# ADR-025: Dispatch Hardening — Restart Fence, Key Rotation and Restricted Worker Runtime Launch

- **Status:** Proposed (implemented on branch `chore/production-deployment-readiness`, uncommitted at the time of writing; requires owner approval before `Accepted`)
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

1. **Restart fence instead of a persistent replay store.** The Worker Runtime refuses every job whose `issuedAt` is at or before its own start time plus the clock-skew tolerance (`503 JOB_PREDATES_RUNTIME`, transient for the Control Plane Worker, which retries with a new `jobId`). It starts listening only after twice the tolerance, so a job issued after the runtime is reachable is not fenced while the two clocks are within the tolerance (at exactly 5 s of skew the boundary job is fenced; a fenced job is retried with a new `jobId`). Together with the in-memory cache this gives replay protection across restarts without any storage the untrusted runtime would need to write to.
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

- A Worker Runtime restart adds about 10 s before it accepts jobs; dispatches during that time fail as transient and are retried by Temporal.
- Correctness of expiry and the fence depends on clocks within 5 s (NTP required in production).
- Only one Worker Runtime instance per audience is supported.
- The Node.js permission model is a guard rail, not a sandbox: it does not stop malicious native code or network access.

## Re-review addendum (2026-12-05, still Proposed)

An independent re-review (`docs/security/ADR-021-SECURITY-ASSESSMENT.md` §11) found and fixed, within this proposal:

- **Decision 3, read allowlist.** The Node.js permission model follows symbolic links and junctions. The allowlist included the repository `node_modules`, where npm workspaces link to `apps/api` and `apps/web`, so the restricted runtime could read `apps/api/.env` (confirmed on a real process). The allowlist is now the runtime's dependency closure only, and a launch is refused if an allowed directory links outside it. The start-up restriction check also requires `fs.read` to be restricted. (It also lists `inspector`, but on Node.js 24 `process.permission.has('inspector')` is `false` in every case, so that entry proves nothing; the inspector is denied by the permission model itself — `inspector.open()` fails with `ERR_ACCESS_DENIED` — final review 2026-12-05.) The check cannot detect extra path-scoped grants (`--allow-fs-read=<dir>`, `--allow-fs-write=<dir>`) added by a launch that bypasses `npm run start`; only the launcher's plan defines the allowlist.
- **Single instance (Consequence 3).** The runtime now takes a host-local instance lock (loopback TCP port 4101) before anything else and refuses to start if it is held. The kernel releases it on exit or crash. It covers one host or container only; other replicas are not detected, so the deployment must still run exactly one replica.

The owner's decision points and the production isolation options are summarised in the assessment §12.

## Related decisions

ADR-011 (credential-free activities), ADR-021 (boundary and protocol), ADR-024 (Node.js 24 provides the stable permission model).
