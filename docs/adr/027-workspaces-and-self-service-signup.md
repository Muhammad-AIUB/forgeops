# ADR-027: Workspaces and Self-Service Sign-Up

- **Status:** Accepted in direction (the owner's task of 2026-12-09 asked for self-service sign-up for individuals next to invitations for teams). Implemented 2026-12-09. The points under "Owner review" are implementation choices that still need the owner's confirmation.
- **Date recorded:** 2026-12-09
- **Scope:** MVP (Identity module; every module that stores workspace-scoped rows)
- **Amends:** [ADR-026](026-invite-based-onboarding.md) (the "no public sign-up" statements, the global open-invitation index and the global pending cap) and [ADR-009](009-roles-and-self-approval.md) (roles now apply inside a workspace). ADR-003 and ADR-010 are unchanged.

## Context

ForgeOps had no workspace model: every user and every row belonged to one shared installation, and any Owner could read every project, workflow, execution, approval, member and audit event. ADR-026 therefore ruled out public self-registration: a stranger who signed up would have joined that shared space.

The owner now wants both:

- **Individual users** who create an account from the login page and get their own private workspace;
- **Teams**, where an Owner invites members (ADR-026) and members see only that team's workspace.

Public sign-up is only safe once data is isolated per workspace. Adding sign-up without isolation would let anyone read every Owner's data.

## Decision

### 1. Workspace model

- New Identity table `workspaces` (`id`, `name` 1–100 characters after trimming, `created_at`).
- Every user belongs to **exactly one** workspace: `users.workspace_id` (NOT NULL, foreign key, `ON DELETE RESTRICT`). The user's role (Owner or Operator, ADR-009) applies inside that workspace. There is no separate membership table: a user's workspace and role are the membership.
- Workspace-scoped rows store `workspace_id`: `user_invitations` (foreign key, same module), and `projects`, `workflows`, `executions`, `approval_requests` (plain uuid, no cross-module foreign key, ADR-003). `audit_events.workspace_id` is nullable: platform events with no workspace (a refused sign-up, the invitation purge command) store null.
- Child rows (`workflow_versions`, `execution_steps`, `execution_logs`, `execution_step_results`) are reached only through their parent and carry no copy.
- `notifications` stay recipient-scoped: a notification is only ever read by its recipient, who belongs to one workspace.
- Project slugs are unique per workspace (`projects_workspace_slug_uq`), and at most one open invitation exists per workspace and email (`user_invitations_open_email_idx` on `(workspace_id, email)`).

### 2. Self-service sign-up

- New public endpoint `POST /api/v1/auth/signup` with `{ email, displayName, password, workspaceName? }` (strict: no role, no workspace id, no invitation token).
- In **one transaction**: create a workspace (the chosen name, or "<display name>'s workspace"), create the user as its **Owner** through `MembersService.insertMember` (the same path as direct creation and invitation acceptance), audit `workspace.created`, `member.created` (`via: 'signup'`) and `auth.login`, and create a session. The response is the `MeDto` (now with `workspace`) and the session cookie, like login.
- A taken email returns `409 EMAIL_TAKEN` and creates nothing. Two concurrent sign-ups for one email create one account and one workspace: the unique email index decides inside the transaction, and the loser's transaction (including its workspace) rolls back.
- Sign-up uses `LoginThrottlerGuard` with the login limits (per IP + email, per IP, per email), and the same CSRF protection as every state-changing request.
- Sign-up never joins an existing workspace. Joining a team stays Owner-controlled: direct member creation or an invitation (ADR-026). An invitation adds the new user to the inviting Owner's workspace.

### 3. Authorization

- The session resolves the user's `workspaceId` (`SessionsService.validate`) into `AuthUser` and `RequestContext`.
- Every workspace-scoped read and write filters by the caller's workspace on the server. Controllers take the workspace from the session (`@WorkspaceId()`), never from the request.
- A resource of another workspace answers exactly like a missing one (`404`), so ids cannot be probed. This includes updates, archive, draft changes, execution start, cancel and reconcile, approval decisions and signal retry, member changes and invitation revoke.
- Lists, counts, the dashboard and the audit log show only the caller's workspace. The Owner-only invariant ("at least one active Owner") is checked per workspace.
- The Control Plane Worker keeps using module interfaces; security events it audits carry the execution's workspace.
- The system health summary (`system:read`) reports the shared components (database, Temporal, workers, registry), which hold no workspace data. Its approval signal delivery component counts only the caller's workspace. The platform-wide summary is read only by the Control Plane Worker, never over HTTP.

### 4. Migration of existing data

Migration `0006_workspaces.sql` (forward-only): creates `workspaces`; adds nullable `workspace_id` columns; if the database already holds data, creates one "Default workspace" and moves every existing row into it (existing audit events too, with the append-only trigger disabled only for that one statement inside the migration transaction); then sets NOT NULL, adds the foreign keys, indexes and per-workspace unique indexes. Existing users keep their id, email, password, role and active flag, and keep seeing exactly what they saw before. An empty database gets no workspace; the first one comes from sign-up or the seed command.

### 5. Frontend

- Login page: "New to ForgeOps? Create an account" link to `/signup`, and a note that people joining a team use their invitation link.
- New public page `/signup` (inside `AuthProvider`, outside `RequireAuth`): email, display name, optional workspace name, password and confirmation; client validation with the shared schemas; fixed error messages; taken email links to sign-in with the email prefilled; on success the user lands on the dashboard.
- `/invite` is unchanged. The user menu shows the workspace name.

## Owner review

These choices were made to keep the change small and need the owner's confirmation:

1. **One workspace per account.** An email can belong to one workspace only. A person invited to a second team needs a second email. Multi-workspace membership would need a membership table and a workspace switcher.
2. **No email verification.** There is no mail provider ($0 budget). Anyone can sign up with an address they do not own; that address then cannot be invited elsewhere until the account is removed. The `409 EMAIL_TAKEN` answer reveals that an account exists, limited by the login rate limits.
3. **A single-Owner workspace cannot approve its own approval-required steps** (ADR-009: no self-approval). An individual must invite a second Owner to complete such steps.
4. **Pending-invitation cap per workspace** (50 per workspace) instead of one global cap.
5. **Rate limits are per API instance** (as for login and invitations, ADR-026 §8).

## Alternatives Considered

- **Sign-up into the existing shared space.** Rejected: any stranger would read every Owner's data.
- **Sign-up with Owner approval.** Rejected: it does not serve individuals, and still lets anyone create records.
- **Membership table (many workspaces per user) now.** Deferred: it needs a workspace switcher, a per-request workspace choice and more authorization surface; one workspace per user meets the request.
- **Row-level security in PostgreSQL.** Deferred: application-level filtering is consistent with the module boundaries and testable now; RLS can be added later as defence in depth.

## Consequences

- One more public endpoint (`POST /auth/signup`), throttled and CSRF-protected; `test/identity/public-surface.int.test.ts` pins the public surface.
- Every module query that reads workspace-scoped rows takes a workspace id. New modules must do the same.
- Cross-workspace isolation is covered by `test/identity/workspace-isolation.int.test.ts`; sign-up by `test/identity/signup.int.test.ts`; the upgrade by the 0006 case in `test/database/migrations.int.test.ts`.
- Deployment is unaffected: no new service, variable or cost. Running `0006` follows the existing migration procedure.

## Related Decisions

- [ADR-003](003-no-cross-module-foreign-keys.md): `workspace_id` outside Identity is a plain uuid.
- [ADR-009](009-roles-and-self-approval.md): roles and no self-approval, now within a workspace.
- [ADR-010](010-authentication-and-sessions.md): sign-up creates a normal session.
- [ADR-026](026-invite-based-onboarding.md): invitations remain the way to join a team.
