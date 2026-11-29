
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

- POST /api/v1/auth/login
- POST /api/v1/auth/logout
- GET /api/v1/auth/me

## 4. Workflow APIs

- POST /api/v1/workflows
- GET /api/v1/workflows
- GET /api/v1/workflows/:id
- POST /api/v1/workflows/:id/versions

## 5. Execution APIs

- POST /api/v1/workflows/:id/executions
- GET /api/v1/executions/:id
- POST /api/v1/executions/:id/cancel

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
