import { describe, expect, it } from 'vitest';
import { safeError } from './http-exception.filter';

describe('safeError', () => {
  it('drops query parameters from database error messages', () => {
    const err = new Error('Failed query: insert into "users" ...\nparams: a@b.c,$argon2id$v=19$m=19456$secret-hash');
    const safe = safeError(err);
    expect(safe.message).toBe('Failed query: insert into "users" ...');
    expect(JSON.stringify(safe)).not.toContain('argon2id');
  });

  it('never copies extra enumerable fields such as params', () => {
    const err = Object.assign(new Error('boom'), { params: ['token-hash-value'] });
    expect(JSON.stringify(safeError(err))).not.toContain('token-hash-value');
  });

  it('handles non-errors', () => {
    expect(safeError('x')).toEqual({ name: 'NonError', message: 'Non-error value thrown' });
  });
});
