# ADR-026: Invite-Based Onboarding

- **Status:** Accepted (approved by the owner, 2026-12-07). Phase 1 implemented 2026-12-08: the `user_invitations` table, `users_email_normalized_check`, migration `0005_user_invitations.sql` with its preflight, the derived-status SQL and the invitation contracts. Phase 2 implemented 2026-12-08: `InvitationsService` (create with the §8.1 locking protocol, list with the computed `blockedReason`, revoke) and the three Owner endpoints, with `INVITATION_TTL_HOURS` and `INVITATION_MAX_PENDING` settings. Phase 3 implemented 2026-12-08: the public `POST /auth/invitations/preview` and `/accept` endpoints with the §7 acceptance transaction (row lock, `MembersService.insertMember` shared with direct creation, consume and audit in one transaction; rejected attempts audited after the rollback) and `InvitationThrottlerGuard` (`INVITATION_RATE_LIMIT_PER_MINUTE`, `INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES`, per instance, token buckets keyed by its SHA-256). Phase 4 implemented 2026-12-09: the Team page invitation UI (invite dialog with the one-time link panel, invitation list with status, expiry, `EMAIL_TAKEN` blocked reason and revoke), the public `/invite` page (fragment token removed before the router, any request or render; preview, acceptance, no session), the shared `AuthLayout` and the new login footnote, and the operator command `npm run invitations:purge -w @forgeops/api` (dry run by default; `--apply` deletes in one transaction with one `member.invitations_purged` event). No production database or configuration has been changed.
- **Date recorded:** 2026-12-07
- **Date accepted:** 2026-12-07
- **Revised:** 2026-12-07, after the owner's first review: owner decisions recorded (§"Owner Decisions"); transaction, email-normalisation and token-leakage rules made explicit (§2, §7, §13).
- **Revised:** 2026-12-07, after the owner's second review: remaining decisions finalised (decisions 7–10): email check and migration preflight (§2.1, §12), `EMAIL_TAKEN` visibility (§6, §10), limits and their per-instance scope (§8), retention (§2.2).
- **Revised:** 2026-12-07, final narrow review: the pending cap is described as a globally coordinated, transaction-backed cap with a mandatory locking protocol (§8.1), not a database constraint; consistency fixes to derived status, revocation, retention wording and audit atomicity (§2, §2.2, §6, §7, §9, §13).
- **Scope:** MVP (Identity module)
- **Amends:** nothing. ADR-009 and ADR-010 are unchanged; this ADR adds a second, Owner-controlled way to create a user.
- **Amended by:** [ADR-027](027-workspaces-and-self-service-signup.md) (2026-12-09). Public self-service sign-up now exists, but it always creates a new, separate workspace; joining an existing workspace still needs an Owner (direct creation or an invitation, as decided here). An invitation adds the new user to the inviting Owner's workspace. The open-invitation unique index and the pending cap are per workspace. Statements below that say there is no public sign-up describe the state before ADR-027 and are kept as the historical record.

## Context

Accounts are created in two ways today:

1. **Bootstrap.** `apps/api/src/common/database/seed.ts` creates the first Owner on an empty database from `BOOTSTRAP_OWNER_*` variables.
2. **Direct member creation.** `POST /api/v1/members` (`MembersController`, permission `member:manage`, Owner only) creates a user with an Owner-chosen `initialPassword`, in one transaction with a `member.created` audit event (`MembersService.create`).

There is no public sign-up, and the login page says so *(superseded by ADR-027)*. The owner wants a Sign Up path on the login page, without opening public self-registration.

Problems with direct creation that an invitation solves:

- The Owner chooses, and therefore knows, the new user's password, and must pass it to them over some other channel.
- Nothing forces the user to change that password. `POST /auth/password` exists, but it is optional.

Constraints from the current design:

- **Roles, not per-user permissions.** `users.role` is `OWNER` or `OPERATOR`; permissions are derived with `permissionsFor(role)` on every request (`SessionsService.validate`). "Assigning permissions" therefore means choosing the role.
- **ADR-009.** Multi-user, Owner and Operator, no self-approval. The approval workflow compares the approver with the execution's initiator.
- **ADR-010.** Opaque random tokens, only the SHA-256 hash stored, Argon2id passwords, double-submit CSRF on every state-changing request, SameSite=Strict cookies.
- **Rate limiting.** `@nestjs/throttler`, held in memory per instance. On Vercel each function instance counts on its own (`docs/VERCEL_DEPLOYMENT.md` §5); a shared store is an open owner decision and is not made here.
- **No email.** The Notifications module is in-app only (`notifications.service.ts`), and the infrastructure budget is $0. There is no mail provider to send invitations.
- **No secrets in logs, responses or history** (project rules). `Referrer-Policy: no-referrer` is already set by the API and both `vercel.json` files.

## Decision

### 1. Who can invite

- Only users with `member:manage` (Owner) can create, list and revoke invitations. No new permission is added.
- The Owner sets the invitee's **email** and **role** when creating the invitation, and optionally a suggested display name. The role cannot be changed by the invitee and cannot be changed on a pending invitation; to change it, revoke and invite again.
- Inviting with role `OWNER` is allowed (a second Owner is needed to approve an Owner's sensitive executions, ADR-009). Every action on an Owner invitation (create, revoke, accept, rejected acceptance) is audited with severity `security` and the invited role in the metadata (§9); the same applies to Operator invitations.

### 2. Data model: new Identity table `user_invitations`

Owned by the Identity module (ADR-002, ADR-003). Foreign keys point only to `users`, which is in the same module.

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` PK | `defaultRandom()` |
| `email` | `text not null` | Normalised (§2.1); check `user_invitations_email_normalized_check` |
| `display_name` | `text null` | Owner's suggestion; the invitee may change it on acceptance |
| `role` | `text not null` | Check `in ('OWNER','OPERATOR')` |
| `token_hash` | `text not null unique` | SHA-256 hex of the token (same `hashToken` as sessions) |
| `invited_by_user_id` | `uuid not null` → `users.id` | `on delete restrict` |
| `created_at` | `timestamptz not null default now()` | |
| `expires_at` | `timestamptz not null` | `created_at` + TTL |
| `accepted_at` | `timestamptz null` | |
| `accepted_user_id` | `uuid null` → `users.id` | The user the invitation created |
| `revoked_at` | `timestamptz null` | |
| `revoked_by_user_id` | `uuid null` → `users.id` | The Owner who revoked it, or who created the superseding invitation; set whenever `revoked_at` is set |
| `revoked_reason` | `text null` | Check `in ('owner_revoked','superseded')` |

Constraints and indexes:

- Check: not (`accepted_at` is not null and `revoked_at` is not null).
- Check: `accepted_at` is null or `accepted_user_id` is not null.
- Check: `revoked_at` is null or (`revoked_by_user_id` is not null and `revoked_reason` is not null).
- Partial unique index on `email` where `accepted_at is null and revoked_at is null`: at most one open invitation per email. "Open" here includes an expired row that was never accepted or revoked, because an index predicate cannot use `now()`. Creating a new invitation for an email with an open row (pending or expired) marks the old row revoked with reason `superseded`, in the same transaction (§8.1), audited as `member.invitation_revoked`.
- Index on `invited_by_user_id`.

Status is derived, not stored, in this order:

1. `ACCEPTED` if `accepted_at` is set;
2. otherwise `EXPIRED` if `expires_at <= COALESCE(revoked_at, now())`: it expired before it was revoked, or it was never revoked and its time has passed;
3. otherwise `REVOKED` if `revoked_at` is set: it was revoked while still pending;
4. otherwise `PENDING`.

`ACCEPTED`, `REVOKED` and `EXPIRED` are terminal, and a terminal status never changes. In particular, an expired row that is later superseded stays `EXPIRED` (its `revoked_at` only removes it from the open-email index). The terminal time used for retention (§2.2) matches this order. How long rows are kept is in §2.2.

The `sessions` table does not change. The `users` table gets one new check constraint (§2.1) and no new or changed column.

### 2.1 Email normalisation and duplicate protection

- **One normalisation rule** for every path that stores or looks up an email: trim, then lower-case. It is the existing `emailSchema` in `packages/contracts` (`z.string().trim().toLowerCase().email().max(254)`). Direct member creation, invitation creation, the bootstrap seed and login all parse emails with it; no service applies its own variant. (Today `MembersService.create` and `AuthService.login` also call `toLowerCase()` themselves; the implementation keeps that harmless repetition or removes it, but must not add a different rule.)
- `emailSchema` accepts ASCII addresses only (checked 2026-12-07 with the repository's Zod 4.6.7: `ü@example.com` and `a@exämple.com` are rejected). JavaScript `toLowerCase()` and PostgreSQL `lower()` therefore give the same result for every accepted address. Supporting non-ASCII addresses later needs a separate decision.
- **Database-level enforcement**, so a missed call in application code cannot create duplicates:
  - new check `users_email_normalized_check`: `email = lower(btrim(email))`. With it, the existing unique constraint on `users.email` is effectively case-insensitive: `A@x.io` can no longer be stored next to `a@x.io`;
  - the same check on `user_invitations.email`;
  - the existing `users.email` unique constraint is the final guarantee that one email maps to one user, whichever path creates the user;
  - the partial unique index on open invitations (above) guarantees at most one open invitation per email.
- A uniqueness rule across the two tables (no open invitation for an email that already has a user) cannot be a single constraint. It is checked when the invitation is created (`409 EMAIL_TAKEN`) and enforced at acceptance by the `users.email` unique constraint inside the acceptance transaction (§7).
- **Migration preflight** (owner decision 7): the migration checks existing `users` rows before it adds the constraint, and stops if any row breaks the rule. It never normalises, rewrites or deletes existing emails. The exact behaviour is in §12. All current write paths already store normalised emails, so no violation is expected.

### 2.2 Retention of invitation records (owner decision 10)

- **Pending** invitations are kept until they become terminal: accepted, revoked or expired. A pending invitation is never deleted.
- **Terminal** invitations are kept for **1 year** after they became terminal, and may be deleted after that.
- The moment an invitation became terminal is `terminal_at = LEAST(expires_at, COALESCE(accepted_at, revoked_at, expires_at))`, computed, not stored. It agrees with the derived status in §2: `ACCEPTED` → `accepted_at` (always before `expires_at`, since acceptance requires `expires_at > now()`); `REVOKED` → `revoked_at`; `EXPIRED` → `expires_at`, including an expired row that was superseded later.
- A row is eligible for deletion only when `terminal_at < now() - interval '1 year'`. A pending row cannot match: for it `terminal_at` equals `expires_at`, which is still in the future. The cleanup also states the terminal condition explicitly (`accepted_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at <= now()`) as a second guard.
- **Cleanup is allowed, not automatic.** The implementation provides an operator command (proposed: `npm run invitations:purge -w @forgeops/api`), run from a trusted machine like migrations. It is a dry run by default and reports how many rows are eligible; with `--apply` it deletes them in one transaction and records one audit event `member.invitations_purged` (actor null, metadata `{ count, cutoff }`). No scheduler, cron job or new infrastructure is added.
- Deleting invitation rows affects nothing else: no table references `user_invitations`, and users created through an invitation are ordinary users.
- **Audit logs are out of scope.** This ADR does not change the retention of `audit_events` or any other security audit record. Audit events about a deleted invitation stay as they are; their `invitationId` then points to a row that no longer exists, and their own `email` and `role` metadata keep them understandable.

### 3. Token

- 32 random bytes from `crypto.randomBytes`, base64url (43 characters): 256 bits, the same generator as session tokens.
- Only the SHA-256 hash is stored. SHA-256 is enough for a 256-bit random value; Argon2id is for low-entropy passwords.
- The raw token is returned **once**, in the response to the create request. It cannot be read again. A lost link is replaced by inviting again.
- The token is never written to logs, audit metadata, notifications, error messages, analytics, error reports, browser storage or Temporal. §13 lists the rule for each channel.

### 4. Delivery: the Owner copies the link

- No email is sent. The Team page shows the link once, with a copy button and its expiry, and the Owner passes it to the invitee over a channel of their choice.
- The link is built by the **frontend** from its own origin: `https://<app-origin>/invite#token=<token>`. The API returns only the token, so no `PUBLIC_APP_URL` setting is needed and the link cannot be steered by a forged `Host` header.
- The token is in the URL **fragment**. Browsers do not send the fragment to the server, so it does not reach Vercel or API request logs, and `Referrer-Policy: no-referrer` keeps it out of `Referer`. The invite page reads the fragment and immediately removes it with `history.replaceState`.

### 5. Expiry

- Default TTL **72 hours**, configurable with `INVITATION_TTL_HOURS`, validated to 1–168 hours (7 days).
- Expiry is compared with the database clock (`now()`) inside the acceptance statement, so instance clock differences do not matter.

### 6. API

All paths are under `/api/v1`. Every POST passes the existing global `CsrfGuard`, including the public ones (the SPA calls `GET /auth/csrf` first, which works without a session).

**Owner endpoints** (session required, `@RequirePermissions('member:manage')`):

| Method and path | Body | Response |
|---|---|---|
| `POST /members/invitations` | `{ email, role, displayName? }` | `201 { invitation: InvitationDto, token }`; `409 EMAIL_TAKEN` if a user with that email exists (active or not; a deactivated user is reactivated instead) |
| `GET /members/invitations` | query `status?`, `page`, `pageSize` | `Page<InvitationDto>` (never the token or its hash) |
| `POST /members/invitations/:id/revoke` | none | `200 InvitationDto` for a `PENDING` invitation; idempotent `200` for one that is already `REVOKED`; `409 INVITATION_NOT_PENDING` if `ACCEPTED` or `EXPIRED` (a terminal status never changes) |

`InvitationDto`: `id, email, displayName, role, status, blockedReason, invitedBy { id, displayName }, createdAt, expiresAt, acceptedAt, revokedAt`.

`blockedReason` (owner decision 8) is `'EMAIL_TAKEN'` when the invitation is `PENDING` but a user with its email already exists, so it cannot be accepted; otherwise `null`. It is computed when the list is read, by checking `users` (same module), and is never stored: a failed acceptance does not write to the invitation. The Owner sees why the invitation is stuck without having to read the audit log, and can revoke it. (The audit log also has the failed attempt, `member.invitation_rejected` with reason `email_taken`, for Owners with `audit:read`.)

**Public endpoints** (`@Public()`, new `InvitationThrottlerGuard`, `Cache-Control: no-store`):

| Method and path | Body | Response |
|---|---|---|
| `POST /auth/invitations/preview` | `{ token }` | `200 { email, displayName, role, expiresAt }` for a pending invitation; `409 EMAIL_TAKEN` if a user with its email already exists, so the invitee learns before choosing a password |
| `POST /auth/invitations/accept` | `{ token, displayName, password }` | `201 { email }`; no session is created |

The token travels in the request body, never in a path or query string. Preview is a POST for the same reason.

Rejection: an unknown, expired, revoked or already-used token gets the same `400 INVITATION_INVALID` ("This invitation link is invalid or has expired. Ask your workspace Owner for a new one."), so the response does not reveal which case applies. The specific reason goes only to the audit log. Other errors: `400 VALIDATION_FAILED` (password policy, display name), `409 EMAIL_TAKEN` (a user with the email was created meanwhile; the transaction is rolled back and the invitation stays pending, see §7; message: "An account with this email already exists. Try signing in, or contact your workspace Owner."), `429` (rate limit), `403 CSRF_INVALID`. Revealing `EMAIL_TAKEN` to the token holder discloses nothing new: the preview has already shown them the email.

### 7. Acceptance flow and its relation to member creation

**Rule:** consuming the invitation and creating the user happen in **one database transaction**. Either both are committed, or neither is. A user is never created without consuming the invitation, and an invitation is never consumed without creating the user.

Steps:

1. Validate the body with the contract schema. `token` must match `^[A-Za-z0-9_-]{43}$`; `password` uses the existing `passwordSchema` (12–256 characters), the same policy as member creation and password change.
2. **Cheap pre-check, outside the transaction:** read the invitation by token hash without locking. If it is not pending, reject before any Argon2id work, so invalid tokens cannot be used to burn CPU. This read is only an optimisation; it decides nothing. The transaction in step 4 checks everything again.
3. Hash the password with `PasswordService` (Argon2id), outside the transaction so the transaction stays short and holds its row lock briefly.
4. **One transaction** (read committed, the database default; with statement and lock timeouts so a stuck lock cannot hold the request):
   1. **Lock and verify:** `SELECT … FROM user_invitations WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`. Pending, not revoked and not expired are checked in this one statement, against the database clock, and the row stays locked until commit. No row → roll back, `400 INVITATION_INVALID`.
   2. **Create the user** with the email and role **from the locked invitation row** (never from the request), through a shared internal function in `MembersService` (proposed name `insertMember(tx, { email, displayName, role, passwordHash }, ctx, via)`). `MembersService.create` (direct creation) is refactored to call the same function, so normalisation, the uniqueness check, unique-violation handling and the `member.created` audit event are identical for both paths. `via` is recorded in the audit metadata (`direct` or `invitation`).
   3. **Consume:** `UPDATE user_invitations SET accepted_at = now(), accepted_user_id = $user WHERE id = $id AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id`. It must return exactly one row; anything else throws, which rolls back the user insert as well. `accepted_at` and `accepted_user_id` are set in the same statement, so the check constraint (`accepted_at` implies `accepted_user_id`) holds at every moment.
   4. Record `member.invitation_accepted` in the same transaction.
   5. Commit. The two success audit events (`member.created` from 4.2 and `member.invitation_accepted` from 4.4) commit or roll back together with the user and the consumption: the audit log never records an acceptance that did not happen, and every acceptance that happened is recorded.
5. Return `201 { email }`. The frontend redirects to `/login` with the email filled in through router state. No session is created; the login endpoint stays the only place that creates sessions, with its existing throttling and audit.

**Failure handling — a failed user creation never consumes the invitation:**

- Any error inside step 4 (unique violation on `users.email`, check violation, timeout, lost connection, a bug) rolls back the whole transaction. The `UPDATE` in 4.3 is either rolled back with it or never ran, so the invitation stays exactly as it was: pending, usable again until it expires or is revoked.
- A unique violation on `users.email` (someone created that user directly in the meantime) is mapped to `409 EMAIL_TAKEN`. The invitation is **not** revoked automatically; the Owner sees it as pending on the Team page and can revoke it. (The first draft revoked it; that was a consumption caused by a failed creation, so it is removed.)
- Audit events for rejected attempts (`member.invitation_rejected`) are written **after** the rollback, in their own write, outside the failed transaction, so the rollback does not erase them. This is the only audit event written outside the acceptance transaction, and it describes an attempt that changed nothing. Writing it never touches the invitation, the user or the success events.
- If the commit outcome is unknown (connection lost during `COMMIT`), the API returns `503` and does not retry. The client shows "Your account may have been created. Try signing in; if that fails, open the link again." A retry with the same link either succeeds (nothing was committed) or gets `INVITATION_INVALID` (it was committed and the account exists).

**Concurrency — why each race ends correctly:**

| Race | Result |
|---|---|
| Two accepts of the same token | The second blocks on the row lock in 4.1. After the first commits, PostgreSQL re-checks the `WHERE` clause on the new row version, finds `accepted_at` set and returns no row: `INVITATION_INVALID`. One user is created. |
| Accept and revoke at the same time | Both need the row lock. Whichever commits first wins; the other re-evaluates its `WHERE` (`revoked_at IS NULL` or `accepted_at IS NULL`) and changes nothing. Revoke of an accepted (or expired) invitation returns `409 INVITATION_NOT_PENDING`. |
| Accept just as the invitation expires | Expiry is evaluated once, by `expires_at > now()` in 4.1, with the database clock at transaction start. An invitation that passes 4.1 is accepted even if it expires a few milliseconds later, before the commit. |
| Accept and direct creation of the same email | The `users.email` unique constraint lets only one insert commit; the accept that loses rolls back entirely (`EMAIL_TAKEN`, invitation still pending). |
| Accept and a new invitation for the same email (supersede) | The supersede `UPDATE` needs the same row lock. If the supersede commits first, the accept finds `revoked_at` set: `INVITATION_INVALID`. If the accept commits first, the supersede changes nothing, and the new invitation is either rejected by the creation-time `EMAIL_TAKEN` check or, if that check ran before the accept committed, stored as an open invitation for an email that now has a user. Accepting that one fails with `EMAIL_TAKEN` at the `users.email` constraint and consumes nothing; the Owner can revoke it. No duplicate user is possible. |

The invitee cannot choose the email or the role: both come from the invitation row. Changing the email would allow one invitation to be used for a different identity.

Direct member creation (`POST /members` with `initialPassword`) is **kept** for now (owner decision 3), unchanged in behaviour and still restricted to `member:manage`. The Team page makes invitation the default action.

### 8. Rate limiting and other protections

Initial limits (owner decision 9):

| Limit | Value | Where it is enforced | Scope |
|---|---|---|---|
| Pending invitations | at most **50** at a time, workspace-wide (`409 INVITATION_LIMIT`) | Application code, in the create transaction, serialised by a PostgreSQL transaction-scoped advisory lock (§8.1); **not** a database constraint | **Globally coordinated** across all API instances, for code paths that follow §8.1 |
| Requests per client IP (`invite-ip` bucket) | at most **10 per minute**, preview and accept together | `@nestjs/throttler`, in memory | **Per API instance** |
| Attempts per invitation token (`invite-token` bucket, keyed by the token's SHA-256) | at most **5 per 15 minutes**, preview and accept together | `@nestjs/throttler`, in memory | **Per API instance** |

- **Pending cap.** Counted as invitations with status `PENDING` (`accepted_at` and `revoked_at` null and `expires_at > now()`); expired invitations do not count. The cap bounds the damage of a compromised Owner session. How it is enforced, and what it does not guarantee, is in §8.1.
- **The IP and token limits are per Vercel instance, not global.** The throttler keeps its counters in the memory of each API process. On Vercel every function instance that is running has its own counters, and they are not shared or distributed: with *n* instances running, one client can make up to *n* × 10 requests per minute in total, and one token can get up to *n* × 5 attempts per 15 minutes. A cold start resets an instance's counters. This is the same limitation the login buckets already have (`docs/VERCEL_DEPLOYMENT.md` §5); making the limits global needs a shared store, which is a separate owner decision and is **not** made here.
- Why per-instance limits are acceptable for this endpoint: guessing a token is not the threat (256 random bits). The limits exist to bound Argon2id CPU and audit-log noise, and the cheap pre-check in §7 already rejects invalid tokens before Argon2id runs. Single use is enforced by the database (§7), not by the limits.
- The values are configuration with these defaults: `INVITATION_RATE_LIMIT_PER_MINUTE` (10), `INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES` (5), `INVITATION_MAX_PENDING` (50). The configuration validation accepts only positive integers.
- Accepting an invitation does not read or change any existing session. If someone is signed in on the same browser, they stay signed in as themself.
- Revoking an invitation, deactivating the inviting Owner, or changing their role does not affect invitations already accepted. Deactivating the inviting Owner does not revoke their pending invitations; an Owner can revoke them from the Team page.

### 8.1 Pending-cap locking protocol

**What the cap is.** The 50-pending limit is a **globally coordinated, transaction-backed cap**. It is *globally coordinated* because the lock that serialises it lives in the one shared PostgreSQL database, so it applies across every API instance (unlike the per-instance rate limits above). It is *transaction-backed* because the count and the insert run in one database transaction while that lock is held. It is **not a hard database constraint**: PostgreSQL itself does not refuse a 51st pending row. A PostgreSQL advisory lock is cooperative; it only serialises code that asks for it. A path that inserts into `user_invitations` without taking the lock (hand-written SQL, a script, a future feature that skips the protocol) can exceed the cap, and the database will not stop it.

**Protocol (mandatory):**

1. **Every invitation creation path acquires the same lock.** Each transaction that inserts into `user_invitations` first calls `pg_advisory_xact_lock(<INVITATION_CREATE_LOCK_KEY>)`, where the key is one fixed 64-bit constant defined once in the Identity module and used by no other lock in the application. The lock is taken **before** any other lock or read in that transaction, so the lock order is always advisory lock → invitation rows, and no deadlock cycle with acceptance or revocation (which take only row locks) is possible.
2. **Count and insert are in the same database transaction**, in this order, all while the lock is held:
   1. take the advisory lock;
   2. check that no user has the email (`409 EMAIL_TAKEN` otherwise);
   3. supersede an open invitation for the same email, if any (§2);
   4. count `PENDING` invitations, using the database clock (`expires_at > now()`);
   5. if the count is already **50** (`INVITATION_MAX_PENDING`) or more, fail with `409 INVITATION_LIMIT` and **roll back**: nothing is inserted, and the supersede in step 3 is undone, so the old invitation is unchanged;
   6. otherwise insert the new invitation and record `member.invitation_created`;
   7. commit. The lock is released automatically at commit or rollback.
3. **Transaction-scoped only.** The lock must be the `_xact_` variant, never a session-level `pg_advisory_lock`. The API connects through the provider's pooled endpoint (`docs/VERCEL_DEPLOYMENT.md`), where a session-level lock could outlive the request on a shared connection or be taken on a different connection than the one that releases it; a transaction-scoped lock is released with its transaction in all cases.
4. **All future creation paths follow the same protocol.** Any later way of creating invitations (for example bulk invite, email delivery, re-issue, an admin or seed script) must either call the single creation function in the Identity module (proposed `InvitationsService.create`, the only code that inserts into `user_invitations`) or follow steps 1–3 exactly. This is a binding rule of this ADR. A change that adds a creation path without it is a defect, and code review must reject it.

**Why it is correct under concurrency:** while one creation transaction holds the lock, every other creation transaction waits at step 1, so each one counts only after the previous one has committed or rolled back. Read committed sees the committed rows at each statement, so the count in step 4 includes every invitation created before the lock was granted. Acceptance and revocation only ever reduce the number of pending invitations, so they cannot push the total over the cap and do not need the lock. Expiry also only reduces it.

**What it does not guarantee:** writes that bypass the protocol (see above); and the cap counts `PENDING` rows at creation time only, so it does not limit how many invitations exist over time.

### 9. Audit events

Successful changes are audited through `AuditService` in the same transaction as the change, so an event exists if and only if the change committed. The one exception is `member.invitation_rejected`, written after the rollback because it records an attempt that changed nothing (§7). `member.invitations_purged` is written in the purge transaction (§2.2). Metadata holds the invitation id, never the token or its hash:

| Action | Actor | Severity | Metadata (never the token) |
|---|---|---|---|
| `member.invitation_created` | Owner | `security` | `email, role, expiresAt`, `invitationId` |
| `member.invitation_revoked` | Owner (who revoked it, or who created the superseding invitation) | `security` | `email, role, reason: owner_revoked / superseded`, `invitationId` |
| `member.invitation_accepted` | new user | `security` | `email, role, invitationId` |
| `member.created` | new user | `security` | `email, displayName, role, via: 'invitation'` |
| `member.invitation_rejected` (outcome `denied`) | null | `security` | `reason: unknown / expired / revoked / used / email_taken`, `invitationId`, `role` when known |

### 10. Frontend

- **Shared auth layout.** The brand panel and card from `LoginPage.tsx` move into a shared `AuthLayout` component used by both pages, so Login and invitation acceptance look the same.
- **Login page.** No public Sign Up button. The footnote changes to: "Access is by invitation. If a workspace Owner invited you, open the invitation link you received." *(Superseded by ADR-027 §5: the login page links to `/signup` and tells people joining a team to use their invitation link.)*
- **New public route `/invite`** (`AcceptInvitationPage`, outside the auth guard, like `/login`):
  1. read the fragment token and remove it from the address bar before anything else runs (§13); no token → the invalid-link state;
  2. `GET /auth/csrf`, then `POST /auth/invitations/preview`;
  3. show the email and role read-only, with display name (prefilled), password and confirm password fields;
  4. client-side validation with the shared contract schemas (password length, match, display name), then server errors mapped to the same field and form messages as the login page;
  5. states: loading, invalid or expired link, too many attempts, network error, success (send to `/login` with the email prefilled through router state, not the URL).
- **Team page.** "Invite member" (email, role, optional display name) becomes the primary action. After creation, a one-time panel shows the link with a copy button, its expiry and a warning that it will not be shown again (handling rules in §13). A "Pending invitations" list shows status and expiry, with Revoke. A pending invitation with `blockedReason = 'EMAIL_TAKEN'` is marked "Cannot be accepted: a member with this email already exists" with Revoke as the suggested action. On `/invite`, `EMAIL_TAKEN` shows the API message with a link to `/login`. The existing direct-creation form stays as a secondary action.

### 11. Contracts

New Zod schemas and types in `packages/contracts`: `invitationTokenSchema`, `createInvitationRequestSchema`, `listInvitationsQuerySchema`, `invitationDtoSchema` / `InvitationDto`, `invitationStatusSchema`, `previewInvitationRequestSchema`, `invitationPreviewDto`, `acceptInvitationRequestSchema`. They reuse `emailSchema`, `displayNameSchema`, `passwordSchema` and `ROLES`.

### 12. Migration and rollout

1. Add the table to `identity.schema.ts` and the check to `users`, and generate one Drizzle migration (`0005_user_invitations.sql`). No existing column or row changes. Statement order in the migration:
   1. **preflight** on `users.email` (below);
   2. create `user_invitations` with its checks and indexes;
   3. add `users_email_normalized_check`.
2. Run the migration from a trusted machine with the direct (non-pooled) URL **before** deploying the new API code, as `docs/VERCEL_DEPLOYMENT.md` prescribes. The current API ignores the new table and already stores normalised emails, so the migration is safe to run first.

**Preflight behaviour** (owner decision 7):

- The first statement of the migration is a `DO` block that counts `users` rows where `email <> lower(btrim(email))`. If the count is not zero it raises an exception whose message gives **only the count** and the name of this ADR (no email addresses, which would otherwise end up in terminal or CI logs), for example: `ADR-026 preflight failed: 2 users have a non-normalised email. No changes were made.`
- The repository's migration runner (`apps/api/src/common/database/migrate.ts`, Drizzle's `node-postgres` migrator) applies all pending migrations inside **one transaction** (checked 2026-12-07 in `drizzle-orm/pg-core/dialect.js`: `session.transaction(...)` around every statement and the `__drizzle_migrations` record). The exception therefore rolls back the whole run: no table is created, no constraint is added, no existing row is changed, and the migration is not recorded as applied, so it runs again from the start next time.
- The migration **never normalises, rewrites or deletes** existing emails. Fixing a reported row is a separate, manual step that the owner decides on; the ADR gives a read-only query to find the rows (`SELECT id, email FROM users WHERE email <> lower(btrim(email));`), run by the operator, not by the migration.
- The preflight is for a clear error message. Even without it, `ALTER TABLE … ADD CONSTRAINT … CHECK` validates every existing row and fails the same transaction; the constraint is not added as `NOT VALID`.
- `ADD CONSTRAINT` briefly takes an exclusive lock on `users`, blocking logins and member writes for the time it takes to scan the table, which is small for this application.
3. Deploy the API, then the web app. The web app only shows the invite UI when the API is new enough (both deploy from the same commit, so they normally arrive together).
4. Rollback: redeploy the previous commit. The table and the check can stay (the previous code satisfies the check). Dropping the table loses only invitation history (audit events remain, since `audit_events` is append-only). Users already created by accepted invitations are ordinary users and are unaffected.
5. No data backfill and no feature flag. To stop new onboarding, revoke pending invitations.

### 13. Token leakage controls

The raw token exists in four places only: the create response, the Owner's screen until the panel is closed, the channel the Owner uses to send it, and the invitee's browser until acceptance. Every other channel must never see it:

| Channel | Rule |
|---|---|
| **URLs and server logs** | The token is only ever in the URL fragment (`/invite#token=…`), which browsers do not send to servers; Vercel and API request logs therefore never see it. API calls carry it only in POST bodies. Pino does not log request or response bodies, and the existing `*.token` redaction path stays as a second line of defence. |
| **Browser history and address bar** | On load, `/invite` reads the fragment and calls `history.replaceState` to remove it **before** rendering, making any request or loading anything else, so the session history entry, the address bar and a later bookmark hold only `/invite`. The page title never contains the token. Residual risk: the browser's global history may already have recorded the full URL at navigation time; single use and the expiry (72 hours by default, at most 7 days) make that copy useless once the invitation is accepted, revoked or expired. |
| **Referer and third parties** | `Referrer-Policy: no-referrer` (already set). `/invite` loads no third-party script, font, image or frame. |
| **API responses** | The token is in the create response only (`Cache-Control: no-store`). List, revoke, preview and accept responses never contain it. Validation errors carry only `path` and `message` (`ZodPipe`), never the submitted value; token schema messages are fixed strings. |
| **Errors and stack traces** | The global exception filter logs unexpected errors through `safeError`, which already cuts Drizzle's `params:` section (the bound values) out of the message and returns no request data to the client. In any case the token is hashed before any query, so a database error could only ever contain `token_hash`, never the raw token. |
| **Audit, notifications, Temporal** | Audit metadata holds `invitationId`, never the token or its hash. No notification or Temporal payload carries invitation data. |
| **Analytics and error reporting** | None is installed in the web app or API today (checked 2026-12-07). Adding any analytics, error-reporting or session-replay tool later must exclude `/invite`, strip URL fragments and exclude the invitation panel and request bodies; that is a condition of adding the tool, recorded here so it is not forgotten. |
| **Browser storage and caches** | The token is never written to `localStorage`, `sessionStorage`, IndexedDB, cookies or the React Query cache. On the invite page it lives in component state; on the Team page the create mutation's result is kept only in the panel's state and cleared when the panel closes or the page unmounts. |
| **Console** | No `console.*` call logs the token, the link or the create response. |
| **Clipboard and copy UI** | The link is shown in a read-only field (`autocomplete="off"`, `spellcheck="false"`). Copying happens only when the Owner clicks Copy (`navigator.clipboard.writeText`); nothing is copied automatically and the clipboard is never read. The confirmation toast says "Link copied" and never contains the link. The panel tells the Owner to send the link through a private channel and not to paste it anywhere public. The app does not try to clear the clipboard afterwards: that needs read permission and could erase other content the user copied. |
| **Password managers** | On `/invite` the email is a read-only field with `autocomplete="username"` and the password fields use `autocomplete="new-password"`, so a password manager saves the new account and never stores the token. |

## Alternatives Considered

- **Public self-registration.** Rejected: anyone could create an account, and the Owner/Operator split (ADR-009) would depend on a default role chosen for strangers. *(Revisited in ADR-027: with per-workspace isolation, a self-registered user becomes Owner of a new, empty workspace only, so no default role is granted in anyone else's workspace.)*
- **Self-registration with Owner approval** (sign up, then wait to be approved). Rejected: still lets anyone create records and request access; the request goals are met with less exposure by invitations.
- **Email delivery of invitations.** Not chosen now: needs a mail provider, a sender domain and secrets, against the $0 budget. Can be added later on top of this design, since the token, table and endpoints stay the same.
- **Token in the query string or path.** Rejected: would be written to request logs and could leak through history or proxies. The fragment avoids both.
- **Storing the token encrypted so it can be shown again.** Rejected: needs a key and makes the stored value usable. Re-inviting is simpler.
- **Argon2id for the token hash.** Not needed: the token is 256 random bits; SHA-256 matches session tokens (ADR-010).
- **Automatic sign-in after acceptance.** Rejected by the owner (decision 4): it would add a second session-creating path that bypasses the login throttling and flow.
- **Per-user permissions chosen on the invitation.** Not possible without changing ADR-009: permissions come from the role.
- **Replacing direct member creation immediately.** Rejected for now by the owner (decision 3).
- **Claiming the invitation with one conditional `UPDATE` before creating the user** (first draft). Replaced: setting `accepted_at` before the user exists breaks the `accepted_at` ⇒ `accepted_user_id` check, and the lock-verify-insert-consume order in §7 states the atomicity more plainly.
- **Revoking the invitation automatically when the email is taken at acceptance** (first draft). Removed: a failed user creation must not change the invitation.
- **Case-insensitive unique index on `lower(email)`.** Not needed: the normalisation check makes the existing unique constraint case-insensitive, without a second index on `users`.

## Consequences

- One new Identity table, one new check constraint on `users`, and five new endpoints (three Owner, two public). The two public endpoints are new attack surface and are throttled, CSRF-protected and generic in their errors.
- The Owner no longer has to know new users' passwords when using invitations.
- Owners must deliver links themselves. A link that is forwarded before use can be used by whoever holds it; the expiry, single use, revocation, the read-only email shown on the invite page and the audit trail limit this.
- `MembersService` gains a shared insert path used by both creation routes, so their rules cannot drift apart.
- The public endpoints' rate limits are per instance, not global (§8). The rules that matter for correctness do not depend on them: single use, expiry and unique email are enforced by the database (row lock, conditional update, constraints); the pending cap is a globally coordinated, transaction-backed cap that holds only for creation paths following the locking protocol (§8.1).
- Every future invitation creation path is bound by the locking protocol in §8.1.
- Invitation records older than a year after reaching a terminal state can be purged by an operator; audit history of invitations is kept under the existing audit retention.
- ADR-009 is unchanged: roles, permissions, the self-approval rule and the approval workflow are not touched. As today, one person holding two Owner accounts could approve their own executions; this was already possible with direct creation and is not addressed here.
- ADR-010 is unchanged: sessions are created only by login.
- Documents to update when this ADR is accepted and implemented: `docs/SECURITY_DESIGN.md` §1 and §5, `docs/DATA_ARCHITECTURE.md` (Identity tables), `docs/API_DESIGN.md` (auth and members), `docs/adr/README.md` (index), `ARCHITECTURE_DECISIONS.md`, `docs/VERCEL_DEPLOYMENT.md` (new settings).

### Tests required before acceptance of the implementation

- Owner can create, list and revoke; Operator gets `403` on all three; anonymous gets `401`.
- Token is returned only on create; never in list, revoke, preview or accept responses, audit rows, captured log output or validation errors (tests submit a known token and search the output for it).
- Accept succeeds once; a second accept, and two concurrent accepts (integration test against PostgreSQL), give exactly one user and one consumed invitation.
- Atomicity: a forced failure after the user insert (for example an injected error before the consume step) leaves no user and a pending invitation; a forced failure in the consume step leaves no user.
- Expired, revoked, used and unknown tokens all return the same `INVITATION_INVALID`, with the right audit reason; an invitation that expires between the pre-check and the transaction is rejected.
- Email taken between invite and accept → `EMAIL_TAKEN`, no user created, invitation still pending (row unchanged), rejection audited; the list shows it with `blockedReason = 'EMAIL_TAKEN'`; preview returns `409 EMAIL_TAKEN`.
- Pending cap: with 50 pending invitations the next create returns `409 INVITATION_LIMIT` and inserts nothing (row count unchanged, no `member.invitation_created` event, a superseded row in the same request left unchanged); with 49 pending, two concurrent creates (separate connections, integration test against PostgreSQL) give exactly one success; expired invitations do not count; superseding an invitation at 50 pending does not raise the count. A test also asserts that `user_invitations` is inserted into from one function only (`InvitationsService.create`).
- Derived status: an expired row later superseded stays `EXPIRED`; revoke of an `EXPIRED` or `ACCEPTED` invitation returns `409 INVITATION_NOT_PENDING`; `terminal_at` matches the status for each case in §2.2.
- Migration preflight: against a database with a non-normalised email, the migration fails with the count-only message, and afterwards the table does not exist, the constraint does not exist, the row is unchanged and the migration is not recorded.
- Retention: the purge command in dry-run changes nothing; with `--apply` it deletes only rows whose `terminal_at` is more than 1 year old, never a pending row (including a test fixture whose `created_at` is backdated by more than a year while its `expires_at` is still in the future), and writes one `member.invitations_purged` audit event; no `audit_events` row is deleted.
- Email normalisation: `" A@X.io "` creates `a@x.io`; inserting a non-normalised email directly in SQL fails the check on both tables; a direct member and an invitation for `A@x.io` and `a@x.io` cannot both produce users.
- Concurrent revoke and accept: exactly one wins.
- A new invitation for the same email supersedes the old one.
- CSRF required on the public POSTs; rate limits return `429`.
- The created user has the invited role and can log in; the approval rules of ADR-009 behave the same for that user. Owner invitations produce the audit events in §9.
- Frontend: fragment removed from the address bar before the preview request; token absent from storage, the React Query cache and console output; copy only on click, toast without the link; validation messages; invalid-link state; redirect to `/login` without a session.

## Owner Decisions (2026-12-07)

1. Invitation lifetime: default 72 hours, maximum 7 days (§5).
2. Owners may invite other Owners; every such action is audited (§1, §9).
3. Direct member creation with an initial password stays available for now, restricted by the existing `member:manage` authorization (§7).
4. After accepting, the user is redirected to the login page; no session is created automatically (§7).
5. Delivery is manual copy-link; email integration is out of scope (§4).
6. The overall design direction is approved, subject to the security clarifications now in §2.1, §7 and §13.
7. **Users email check constraint: approved.** `users_email_normalized_check` is added after a preflight; if existing rows break the rule the migration stops without changing data; existing emails are never normalised automatically (§2.1, §12).
8. **`EMAIL_TAKEN`: approved.** The invitation stays pending and is not revoked automatically; no in-app notification in this release; the Owner sees the reason as `blockedReason` in the invitation list and the API returns a clear `409 EMAIL_TAKEN` (§6, §7, §10).
9. **Initial limits: approved.** 50 pending invitations; 10 requests per IP per minute; 5 attempts per token per 15 minutes. The IP and token limits are per Vercel instance, not globally distributed (§8). The pending cap is a globally coordinated, transaction-backed cap enforced by a mandatory advisory-lock protocol, not a hard database constraint (§8.1, final review).
10. **Retention: changed.** Pending invitations are kept until accepted, revoked or expired; terminal invitations are kept for 1 year and may then be deleted by an operator command; security audit log retention is not changed by this ADR (§2.2).

## Still Open

No decision inside this ADR's scope is open. The owner accepted the ADR on 2026-12-07.

Deferred, outside this ADR (recorded so they are not lost; none blocks acceptance):

1. A shared rate-limit store that would make the IP and token limits global (already open for the login limits, `docs/VERCEL_DEPLOYMENT.md` §5).
2. Automating the invitation purge (a scheduled job); today it is an operator command.
3. Email delivery of invitations.
4. Non-ASCII email addresses.

## Related Decisions

- ADR-002 / ADR-022 — Identity module owns its tables.
- ADR-003 — No cross-module foreign keys (all new keys stay inside Identity).
- ADR-009 (F4) — Roles and self-approval prohibition; unchanged.
- ADR-010 (D7, F13) — Token, hashing, CSRF and session rules reused; unchanged.
