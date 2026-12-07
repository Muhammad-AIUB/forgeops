import { describe, expect, it } from 'vitest';
import {
  acceptInvitationRequestSchema,
  createInvitationRequestSchema,
  emailSchema,
  INVITATION_STATUSES,
  invitationDtoSchema,
  invitationPreviewDtoSchema,
  invitationStatusSchema,
  invitationTokenSchema,
  listInvitationsQuerySchema,
  previewInvitationRequestSchema,
} from './index';

// 43 base64url characters: the shape of a real token (ADR-026 §3). Test value only.
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
const ID = '11111111-1111-4111-8111-111111111111';

describe('invitation contracts (ADR-026 §11)', () => {
  it('normalises emails with the one shared rule: trim, then lower-case', () => {
    expect(emailSchema.parse(' A@X.io ')).toBe('a@x.io');
    expect(createInvitationRequestSchema.parse({ email: ' New.User@Example.TEST ', role: 'OPERATOR' })).toEqual({
      email: 'new.user@example.test',
      role: 'OPERATOR',
    });
  });

  it('accepts only 43-character base64url tokens', () => {
    expect(invitationTokenSchema.safeParse(TOKEN).success).toBe(true);
    for (const bad of [TOKEN.slice(1), `${TOKEN}A`, `${TOKEN.slice(1)}=`, `${TOKEN.slice(1)}+`, `${TOKEN.slice(1)}/`, '', 42, null]) {
      expect(invitationTokenSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('never echoes a rejected token in its validation message', () => {
    const almost = `${TOKEN.slice(1)}!`;
    const result = previewInvitationRequestSchema.safeParse({ token: almost });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).not.toContain(almost);
    expect(result.error?.issues[0]?.message).toBe('Invalid invitation token');
  });

  it('create: email and role required, display name optional, roles limited, unknown keys rejected', () => {
    expect(createInvitationRequestSchema.safeParse({ email: 'a@x.io', role: 'OWNER', displayName: '  Ann ' }).data).toEqual({
      email: 'a@x.io',
      role: 'OWNER',
      displayName: 'Ann',
    });
    expect(createInvitationRequestSchema.safeParse({ email: 'a@x.io' }).success).toBe(false);
    expect(createInvitationRequestSchema.safeParse({ email: 'a@x.io', role: 'ADMIN' }).success).toBe(false);
    expect(createInvitationRequestSchema.safeParse({ email: 'not-an-email', role: 'OPERATOR' }).success).toBe(false);
    expect(createInvitationRequestSchema.safeParse({ email: 'a@x.io', role: 'OPERATOR', token: TOKEN }).success).toBe(false);
  });

  it('accept: the invitee supplies only token, display name and a policy-compliant password', () => {
    const ok = { token: TOKEN, displayName: 'Ann', password: 'a-long-enough-password' };
    expect(acceptInvitationRequestSchema.safeParse(ok).success).toBe(true);
    expect(acceptInvitationRequestSchema.safeParse({ ...ok, password: 'short' }).success).toBe(false);
    expect(acceptInvitationRequestSchema.safeParse({ ...ok, displayName: '   ' }).success).toBe(false);
    // Email and role always come from the invitation row, never from the request (§7).
    expect(acceptInvitationRequestSchema.safeParse({ ...ok, email: 'other@x.io' }).success).toBe(false);
    expect(acceptInvitationRequestSchema.safeParse({ ...ok, role: 'OWNER' }).success).toBe(false);
  });

  it('list query: optional derived status filter with the shared pagination defaults', () => {
    expect(listInvitationsQuerySchema.parse({})).toEqual({ page: 1, pageSize: 20 });
    expect(listInvitationsQuerySchema.parse({ status: 'EXPIRED', page: '2' })).toEqual({ page: 2, pageSize: 20, status: 'EXPIRED' });
    expect(listInvitationsQuerySchema.safeParse({ status: 'SUPERSEDED' }).success).toBe(false);
    expect(INVITATION_STATUSES.map((s) => invitationStatusSchema.parse(s))).toEqual(['PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED']);
  });

  it('DTOs cannot carry the token or its hash', () => {
    const dto = {
      id: ID,
      email: 'a@x.io',
      displayName: null,
      role: 'OPERATOR',
      status: 'PENDING',
      blockedReason: 'EMAIL_TAKEN',
      invitedBy: { id: ID, displayName: 'Olivia' },
      createdAt: '2026-12-08T10:00:00.000Z',
      expiresAt: '2026-12-11T10:00:00.000Z',
      acceptedAt: null,
      revokedAt: null,
    };
    expect(invitationDtoSchema.safeParse(dto).success).toBe(true);
    expect(invitationDtoSchema.safeParse({ ...dto, token: TOKEN }).success).toBe(false);
    expect(invitationDtoSchema.safeParse({ ...dto, tokenHash: 'abc' }).success).toBe(false);
    expect(invitationDtoSchema.safeParse({ ...dto, blockedReason: 'OTHER' }).success).toBe(false);

    const preview = { email: 'a@x.io', displayName: 'Ann', role: 'OWNER', expiresAt: '2026-12-11T10:00:00+00:00' };
    expect(invitationPreviewDtoSchema.safeParse(preview).success).toBe(true);
    expect(invitationPreviewDtoSchema.safeParse({ ...preview, token: TOKEN }).success).toBe(false);
  });
});
