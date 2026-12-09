
# ForgeOps - Security Design

## 1. Authentication

- MVP uses local email and password authentication.
- Passwords must be hashed using Argon2id.
- Sessions must be managed securely.
- Session cookies must use HttpOnly, Secure and appropriate SameSite settings.
- Login endpoints must have rate limiting.
- Accounts are created by self-service sign-up (a new workspace with its own Owner), by an Owner directly, or by accepting an invitation (ADR-026, ADR-027). Sign-up uses the login rate limits and never joins an existing workspace.

## 2. Authorization

Every user belongs to exactly one workspace, and roles apply inside it (ADR-027). The server filters every workspace-scoped read and write by the session's workspace; a resource of another workspace answers `404` like a missing one.

ForgeOps uses Role-Based Access Control (RBAC).

Initial roles:
- Owner
- Operator

## 3. Permissions

Owner:
- workflow:create
- workflow:edit
- workflow:read
- execution:start
- execution:read
- execution:cancel
- execution:approve
- execution:reconcile (L4.5, ADR-023: end an execution whose orchestration workflow is gone; separate from cancel)
- audit:read

Operator:
- workflow:read
- execution:start
- execution:read

## 4. Approval Authorization

Who may approve (ADR-009):

- Starting an execution and approving an execution are separate permissions.
- Only users with `execution:approve` (Owner) may approve or reject. Operators cannot approve.
- A user cannot approve their own sensitive approval-required execution. The initiator is the execution's triggering user. This rule is fixed, not configurable.
- An execution started by an Owner must be approved by a different Owner. If no other Owner approves it, the approval times out and the execution ends as TIMED_OUT (ADR-007).

Approval requirements and outcomes:

- Sensitive operations require explicit approval. The Activity Registry sets the minimum requirement; workflow steps may add to it but not weaken it (ADR-008).
- Approval decisions, including rejection reasons, are recorded in the audit history (ADR-007).

## 5. API Security

- Protected endpoints require authentication.
- Every sensitive operation requires authorization checks.
- Validate user input.
- Enforce resource-level access checks.
- Apply rate limiting to sensitive endpoints.

## 6. Session Security

- Sessions must expire.
- Logout must invalidate the session.
- Password changes should invalidate existing sessions.
- Session identifiers must be unpredictable.

## 7. Execution Trust Boundary (ADR-021)

- Jobs and results are signed with Ed25519 in both directions; the untrusted Worker Runtime holds only the Control Plane **public** key.
- Replay: one-time `jobId`s, 60 s validity, in-memory cache plus a restart fence (ADR-025 Proposed). Per process only: one Worker Runtime instance (host-local lock; replicas on other hosts are not detected).
- The Worker Runtime receives no database, Temporal or API credential, runs under the Node.js permission model, and refuses to start otherwise in production.
- Results reach the control plane only in the response to its own request; there is no result endpoint. The Execution module is the only state writer.
- Full threat model, findings and the production checklist: `docs/security/ADR-021-SECURITY-ASSESSMENT.md`.

## 8. Future Improvements

- OAuth authentication.
- Organization-level permissions.
- Multi-factor authentication.
- SSO integration.
