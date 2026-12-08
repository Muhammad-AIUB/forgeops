import { describe, expect, it, vi } from 'vitest';
import { INVITATION_OUTCOME_UNKNOWN } from '@forgeops/contracts';
import type { Database } from '../../common/database/database.module';
import { AppError } from '../../common/errors/app-error';
import type { AuditService } from '../audit/audit.service';
import { InvitationAcceptanceService } from './invitation-acceptance.service';
import type { MembersService } from './members.service';
import type { PasswordService } from './password.service';

const TOKEN = 'A'.repeat(43);
const INVITATION = { id: '11111111-1111-4111-8111-111111111111', email: 'invitee@example.test', role: 'OPERATOR' as const };
const USER = { id: '22222222-2222-4222-8222-222222222222', displayName: 'Ivy' };

/** A query-builder stub: every chained call returns itself; awaiting it yields `rows`. */
function chain(rows: unknown[]): unknown {
  const target = {
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject),
  };
  const proxy: unknown = new Proxy(target, {
    get: (t, prop) => (prop === 'then' ? t.then : () => proxy),
  });
  return proxy;
}

/**
 * The transaction body succeeds and then COMMIT fails (connection lost): ADR-026 §7 requires 503 with the "may have
 * been created" message, no retry, and no rejected-attempt audit, since the acceptance may have committed.
 */
function setup(commit: 'fails' | 'succeeds') {
  const tx = {
    execute: vi.fn(async () => undefined),
    select: vi.fn(() => chain([INVITATION])),
    update: vi.fn(() => chain([{ id: INVITATION.id }])),
  };
  const db = {
    select: vi.fn(() => chain([{ id: INVITATION.id, role: INVITATION.role, status: 'PENDING' }])),
    transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
      const result = await fn(tx);
      if (commit === 'fails') throw new Error('Connection terminated unexpectedly');
      return result;
    }),
  };
  const members = { insertMember: vi.fn(async () => USER) };
  const passwords = { hash: vi.fn(async () => '$argon2id$stub') };
  const audit = { record: vi.fn(async () => undefined) };
  const service = new InvitationAcceptanceService(
    db as unknown as Database,
    members as unknown as MembersService,
    passwords as unknown as PasswordService,
    audit as unknown as AuditService,
  );
  return { service, db, members, audit };
}

describe('InvitationAcceptanceService.accept — commit outcome', () => {
  it('returns 503 INVITATION_OUTCOME_UNKNOWN when COMMIT fails, retries nothing and audits no rejection', async () => {
    const { service, db, audit } = setup('fails');
    const err = await service.accept({ token: TOKEN, displayName: 'Ivy', password: 'long-enough-password' }, 'req-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ statusCode: 503, code: INVITATION_OUTCOME_UNKNOWN });
    expect((err as AppError).message).toBe('Your account may have been created. Try signing in; if that fails, open the link again.');
    expect(db.transaction).toHaveBeenCalledTimes(1);
    const actions = audit.record.mock.calls.map((c) => (c as unknown as [{ action: string }])[0].action);
    expect(actions).toEqual(['member.invitation_accepted']);
    expect(JSON.stringify(err)).not.toContain(TOKEN);
  });

  it('returns the email when COMMIT succeeds, with the email and role taken from the locked row', async () => {
    const { service, members } = setup('succeeds');
    await expect(service.accept({ token: TOKEN, displayName: 'Ivy', password: 'long-enough-password' }, null)).resolves.toEqual({
      email: INVITATION.email,
    });
    expect(members.insertMember).toHaveBeenCalledWith(
      expect.anything(),
      { email: INVITATION.email, displayName: 'Ivy', role: 'OPERATOR', passwordHash: '$argon2id$stub' },
      { actor: null, requestId: null },
      'invitation',
    );
  });
});
