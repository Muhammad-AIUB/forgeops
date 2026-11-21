
# ForgeOps - Security Design

## 1. Authentication

- MVP uses local email and password authentication.
- Passwords must be hashed using Argon2id.
- Sessions must be managed securely.
- Session cookies must use HttpOnly, Secure and appropriate SameSite settings.
- Login endpoints must have rate limiting.

## 2. Authorization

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
- execution:cancel
- execution:approve
- audit:read

Operator:
- workflow:read
- execution:start
- execution:read

## 4. Approval Authorization

- Starting an execution and approving an execution are separate permissions.
- Sensitive operations require explicit approval.
- Approval decisions must be recorded in the audit history.
- Self-approval rules must be configurable before production use.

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

## 7. Future Improvements

- OAuth authentication.
- Multi-user support.
- Organization-level permissions.
- Multi-factor authentication.
- SSO integration.
