import { DrizzleQueryError } from 'drizzle-orm/errors';
import { describe, expect, it } from 'vitest';
import { migrationErrorMessage } from './migration-error';

describe('migrationErrorMessage', () => {
  it('prints the database message, not the failed statement', () => {
    const cause = new Error('ADR-026 preflight failed: 2 users have a non-normalised email. No changes were made.');
    const err = new DrizzleQueryError('DO $$ BEGIN ... END $$;', [], cause);
    expect(migrationErrorMessage(err)).toBe(cause.message);
  });

  it('falls back to the error message or its string form', () => {
    expect(migrationErrorMessage(new Error('connect ECONNREFUSED'))).toBe('connect ECONNREFUSED');
    expect(migrationErrorMessage('boom')).toBe('boom');
  });
});
