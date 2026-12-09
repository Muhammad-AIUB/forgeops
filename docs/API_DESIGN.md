
# ForgeOps - API Design

## 1. API Style

ForgeOps uses REST APIs over HTTP.

API base path:

/api/v1

## 2. API Design Principles

- Use consistent REST conventions.
- Version APIs from the beginning.
- Validate all incoming requests.
- Enforce authentication and authorization.
- Return consistent error responses.
- Never expose internal infrastructure details.

## 3. Identity APIs

- POST /api/v1/auth/signup — `{ email, displayName, password, workspaceName? }` → `201 MeDto` and the session cookie (ADR-027). Creates a new workspace with the caller as its Owner; it never joins an existing workspace. `409 EMAIL_TAKEN` creates nothing. Same rate limits and CSRF check as login.
- POST /api/v1/auth/login
- POST /api/v1/auth/logout
- GET /api/v1/auth/me — `MeDto` includes `workspace: { id, name }`

Every other endpoint below works inside the caller's workspace, taken from the session. A resource of another workspace answers `404` like a missing one (ADR-027).

### Invitations (ADR-026)

Owner only (`member:manage`):

- POST /api/v1/members/invitations — `{ email, role, displayName? }` → `201 { invitation, token }`; the only response that ever contains the raw token
- GET /api/v1/members/invitations — `?status&page&pageSize` → `Page<InvitationDto>`
- POST /api/v1/members/invitations/:id/revoke → `200 InvitationDto`; `409 INVITATION_NOT_PENDING` for accepted or expired

Public (no session; CSRF required; rate-limited per client IP and per token, per API instance):

- POST /api/v1/auth/invitations/preview — `{ token }` → `200 { email, displayName, role, expiresAt }`; `409 EMAIL_TAKEN` if a user with the invited email exists
- POST /api/v1/auth/invitations/accept — `{ token, displayName, password }` → `201 { email }`; no session is created, the user signs in through `/auth/login`

The token is sent only in the request body. Unknown, expired, revoked and used tokens all get the same `400 INVITATION_INVALID`; the reason is recorded only in the audit log (`member.invitation_rejected`). Other errors: `400 VALIDATION_FAILED`, `409 EMAIL_TAKEN` (invitation stays pending), `429 RATE_LIMITED`, `403 CSRF_INVALID`, `503 INVITATION_BUSY` (lock or statement timeout; nothing changed, retry) and `503 INVITATION_OUTCOME_UNKNOWN` (connection lost during commit; try signing in).

## 4. Workflow APIs

- POST /api/v1/workflows
- GET /api/v1/workflows
- GET /api/v1/workflows/:id
- POST /api/v1/workflows/:id/versions
- PUT /api/v1/workflows/:id/draft
- DELETE /api/v1/workflows/:id/draft

### Draft revisions (optimistic concurrency)

Several Owners may edit the same workflow. Every draft carries an integer
`revision` so that a stale editor can never overwrite newer work or publish
content they did not review.

Lifecycle:
- A new draft starts at `revision: 1` (workflow create, duplicate, or the
  first save after a publish or discard).
- Every successful save adds 1. Failed saves (validation, size, conflict)
  change nothing.
- Publishing turns the draft into an immutable version that keeps the
  revision it was published at. The next draft starts again at 1.
- Responses that contain a version (`WorkflowVersionDto`, including
  `draft` in the workflow detail) include `revision`.

Save — `PUT /workflows/:id/draft`:

{
  "definition": { "steps": [ ... ] },
  "draftId": "<draft id the client loaded>",
  "expectedRevision": 3
}

- `draftId` and `expectedRevision` are required and are either both set
  (update that draft only if it is still at that revision) or both `null`
  (the client saw no draft; create one only if none exists).
- The update is one conditional statement
  (`... WHERE id = draftId AND status = 'DRAFT' AND revision = expectedRevision`,
  `SET revision = revision + 1`) inside the transaction that locks the
  workflow row, so two requests can never both succeed for one revision.
- Matching the draft id as well as the revision prevents ABA mistakes: a
  new draft created after a publish can reach the same revision number.

Publish — `POST /workflows/:id/versions`:

{
  "draftId": "<draft id the user reviewed>",
  "expectedRevision": 3,
  "changeNote": "optional"
}

- The server validates exactly that revision and publishes it with an
  UPDATE that is conditional on the same revision, in one transaction.
  A save that commits first makes the publish fail; a publish that commits
  first makes the save fail. Stale content is never published.

Conflict — HTTP 409 for a stale save or publish:

{
  "statusCode": 409,
  "code": "DRAFT_REVISION_CONFLICT",
  "message": "The draft was changed by someone else and is now at revision 4. Reload the latest draft and re-apply your changes.",
  "details": {
    "expectedDraftId": "<id>",
    "expectedRevision": 3,
    "currentDraftId": "<id or null>",
    "currentRevision": 4
  }
}

- `currentDraftId` / `currentRevision` are `null` when the workflow has no
  draft any more (it was published or discarded). Only ids and revision
  numbers are returned, never draft content or database errors.
- Clients must not retry automatically. The web builder keeps the user's
  unsaved content, offers "Load latest draft", and lets the user re-apply
  and save their version explicitly on top of the latest revision.

Discard — `DELETE /workflows/:id/draft?draftId=<id>&expectedRevision=3`:

- Both query parameters are required. One conditional DELETE
  (`WHERE id = draftId AND status = 'DRAFT' AND revision = expectedRevision`)
  removes the draft only if it is still the revision the user saw, so a
  newer draft saved by someone else is never deleted (409
  `DRAFT_REVISION_CONFLICT`). No draft at all is 409 `NO_DRAFT`.

## 5. Execution APIs

- POST /api/v1/workflows/:id/executions
- GET /api/v1/executions/:id
- POST /api/v1/executions/:id/cancel
- POST /api/v1/executions/:id/reconcile

### Reconciling an execution (ADR-023)

`POST /api/v1/executions/:id/reconcile` inspects the execution's
orchestration workflow now and applies the same rules as the Control Plane
Worker's automatic scan, including the two-stage `not_found` confirmation and
the namespace-wide breaker. There is no manual override: when the workflow is
`not_found`, the endpoint also describes (read-only) up to 19 other active
executions' workflows, and returns `SUSPECTED_MISCONFIGURATION` without
changing anything if at least 3, and at least half, of all inspected
workflows are missing.

- **Access:** Owners only, through the dedicated permission
  `execution:reconcile` (L4.5). `execution:cancel` alone does not grant it.
  CSRF header required. No body.
- **Response:** 200 `ExecutionReconciliationDto` with these fields:
  - `outcome`:
    - `reconciled_failed`: FAILED with category
      `ORCHESTRATION_WORKFLOW_UNAVAILABLE`;
    - `reconciled_cancelled`: the workflow was cancelled after a ForgeOps
      cancel;
    - `already_terminal`;
    - `workflow_running`;
    - `deferred`.
  - `workflowState`: `running`, `completed`, `failed`, `cancelled`,
    `terminated`, `timed_out`, `continued_as_new`, `not_found` or
    `unknown`; `null` if the workflow could not be inspected.
  - `deferReason`:
    - `TEMPORAL_UNAVAILABLE`
    - `NOT_STARTED`
    - `NOT_FOUND_UNCONFIRMED`: run again at least 60 s later;
    - `SUSPECTED_MISCONFIGURATION`
    - `WORKFLOW_COMPLETED`
    - `UNKNOWN_STATUS`
  - `executionStatus`
  - `manualInterventionRequired`: true for `WORKFLOW_COMPLETED`,
    `UNKNOWN_STATUS` and `SUSPECTED_MISCONFIGURATION`.
  - `detail`
- **Guarantees:**
  - It never starts a workflow.
  - It never changes an approval decision.
  - It never fails an execution because of a Temporal outage.
- **Audit:** every outcome is audited (`execution.reconciled`,
  `execution.reconciliation_skipped` or `execution.reconciliation_deferred`)
  with the Owner as actor.
- **Errors:** 403 `FORBIDDEN`, 404 `EXECUTION_NOT_FOUND`.
- **Privacy:** no Temporal identifiers or error text in the response.

### Starting an execution (ADR-005)

Request body:

{
  "workflowVersionId": "<published workflow version ID>"
}

Validation:
- `workflowVersionId` is required.
- The version must exist, belong to workflow `:id`
  and be published.
- Draft versions and invalid or mismatched version IDs
  are rejected with the error structure in §8
  (for example `INVALID_WORKFLOW_VERSION`).

Pinning:
- The execution is pinned to the given published version.
- Publishing a newer version later does not change the
  snapshot of an execution that has already started.

Response (202 Accepted):

{
  "executionId": "<execution ID>",
  "workflowVersionId": "<pinned workflow version ID>"
}

### Approval decisions (ADR-007, ADR-009)

- POST /api/v1/approvals/:id/approve — body `{ "comment"?: string }`
- POST /api/v1/approvals/:id/reject — body `{ "reason": string }` (required)

Owners only (`execution:approve`), never the execution's initiator, CSRF
header required.

One decision per approval. The approval record is the single source of
truth (security review L4):
- The decision, its audit event, the requester's notification and an
  "undelivered signal" marker are written in one database transaction.
  That transaction locks the approval row first and then the execution
  row, and checks that the approval is still `PENDING`, not past
  `expiresAt`, and that the execution is still waiting for it. If any
  write fails, nothing is recorded.
- Concurrent decisions, the approval timeout and an execution cancel all
  queue on the approval row lock. Exactly one of them changes the
  approval; the others see the final status.
- Response 200 with the decided `ApprovalDto` as soon as the transaction
  has committed. The response does not wait for Temporal (L4.1). A 200
  means the decision is recorded. It does not mean the execution has
  resumed yet: the execution's status changes when the interpreter acts
  on the decision.
- Temporal delivery is asynchronous and at-least-once. After the commit
  the API process claims the decision and starts one signal attempt in
  the background; this attempt only makes delivery faster. Reliability
  comes from the committed "undelivered" marker: the Control Plane Worker
  scans for undelivered decisions every 15 s and redelivers them until
  Execution confirms the signal or reports that the execution no longer
  waits for it. Retries back off exponentially (10 s, doubling, capped at
  5 min). If the API process stops after the commit, or Temporal is
  unreachable, the decision is still delivered later. A decision can be
  signalled more than once (for example after a crash between the signal
  and the marker update); this is harmless, because the interpreter keeps
  one decision per step and checks it against the committed record.
- If the approval timer fires before the signal arrives, the interpreter
  reads the committed decision and follows it, so a late or lost signal
  never loses a decision.

Errors:
- 409 `APPROVAL_ALREADY_DECIDED` (`details.status` is the final status):
  another decision, the timeout or a cancel won, or this is a duplicate or
  retried request. Nothing changes. A client that retries after a timeout
  and gets this error should read the approval to see the outcome.
- 409 `APPROVAL_EXPIRED`: the approval is past `expiresAt`.
- 409 `EXECUTION_NOT_WAITING_FOR_APPROVAL`: the execution moved on
  (cancelled, failed). Nothing is recorded.
- 403 `SELF_APPROVAL_FORBIDDEN` (audited as a security event), 403
  `FORBIDDEN`, 404 `APPROVAL_NOT_FOUND`.

Undecidable requests (L4.5): a request that is still PENDING when its
execution ends becomes `CANCELLED`.
- **Reason.** The cancel path keeps "The execution was cancelled." Any other
  terminal state gives "The execution ended (<status>) before a decision was
  made."
- **Not a decision.** It is not a rejection and records no decider.
- **Reads and lists.** The request stays readable (`GET /approvals/:id`) and
  listable (`?status=CANCELLED`). It never appears under `?status=PENDING`,
  and has `canDecide: false`.
- **Deciding it.** Approve or reject answers 409 `APPROVAL_ALREADY_DECIDED`
  with `details.status: "CANCELLED"`.
- **Never changed.** APPROVED, REJECTED and EXPIRED requests are never
  changed.

### Approval signal delivery (L4.3)

Operator visibility and recovery for committed decisions whose Temporal
signal is not confirmed yet. Lifecycle, attention rules and the manual
procedure: `docs/FAILURE_HANDLING.md` §8.

- GET /api/v1/approvals/signal-deliveries?attention=true|false&page&pageSize
  (`system:read`: Owners and Operators). Returns `SignalDeliveryOverviewDto`:
  a page of undelivered APPROVED / REJECTED decisions, oldest first, plus
  a `summary`.
  - Each item has these fields:
    - `approvalId`, `executionId`, `workflowId`, `workflowName`, `stepId`,
      `stepName`, `decision`;
    - `decidedAt` and `ageSeconds`;
    - `attempts` and `lastAttemptAt`;
    - `nextAttemptAt`, the earliest time of the next automatic attempt;
    - `lastError`, a stable code: `TEMPORAL_UNAVAILABLE`,
      `WORKFLOW_UNAVAILABLE`, `EXECUTION_NOT_FOUND` or `UNKNOWN`;
    - `attention`, a list of reasons: `stuck`, `repeated_failures`,
      `workflow_unavailable`.
  - Items never contain step inputs, the rejection reason or the comment.
  - `attention=true` returns only the decisions that need attention.
  - The `summary` holds the pending count, the attention count, a count
    per reason, `oldestPendingAgeSeconds`, `maxAttempts` and the
    configured thresholds.
- POST /api/v1/approvals/:id/signal-delivery/retry
  (`execution:approve`: Owners only; CSRF header required; no body).
  - Runs one delivery attempt now for the decision that is already
    committed. It never changes the decision; any body is ignored.
  - The row is claimed exactly as the redelivery scan claims it (row lock
    with `SKIP LOCKED`, attempt counted). It therefore cannot overlap a
    scan or another retry.
  - Response 200 `SignalRetryResultDto` with a `result`:
    - `delivered`: the interpreter received the decision.
    - `not_needed`: the execution no longer waits for it.
    - `failed`: `error` gives the code. The decision stays committed and
      automatic redelivery continues. `WORKFLOW_UNAVAILABLE` and
      `EXECUTION_NOT_FOUND` need manual investigation.
    - `in_progress`: another attempt was claimed less than 15 s ago, or
      the row is locked by another claimer.
    - `not_eligible`: `ineligibleReason` is `NOT_DECIDED` (PENDING,
      EXPIRED or CANCELLED) or `ALREADY_DELIVERED`. An already delivered
      signal is never sent again.
  - Every request is audited:
    - `approval.signal_retry_requested`, in the claim transaction;
    - `approval.signal_retry_completed`, after the attempt.
  - Errors: 403 `FORBIDDEN`, 404 `APPROVAL_NOT_FOUND`.
- The response never contains Temporal identifiers, addresses or error
  text.

## 6. Audit APIs

- GET /api/v1/audit-events

## 7. Execution Behavior

- Execution requests are asynchronous.
- Successful execution requests return HTTP 202 Accepted.
- Every execution references a specific workflow version.
- Execution status is retrieved separately.
- Temporal implementation details remain hidden from API consumers.

## 8. Error Handling

All API errors must follow a consistent structure.

Example:

{
  "statusCode": 400,
  "code": "INVALID_WORKFLOW_VERSION",
  "message": "The requested workflow version is invalid."
}

## 9. Security

- Protected endpoints require authentication.
- Authorization must be checked for every sensitive operation.
- Validate resource ownership and permissions.
- Never expose secrets in API responses.
