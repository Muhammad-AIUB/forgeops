import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });
}

/**
 * ADR-026 §8.1, rule 4: `InvitationsService.create` is the only code that inserts into `user_invitations`, so every
 * creation path takes the pending-cap advisory lock. A second insert site is a defect.
 */
describe('user_invitations insert path', () => {
  it('is inserted into from InvitationsService.create only', () => {
    const sites: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, 'utf8');
      const drizzleInserts = text.match(/\.insert\(\s*(userInvitations|inv)\s*\)/g) ?? [];
      const sqlInserts = text.match(/insert\s+into\s+"?user_invitations"?/gi) ?? [];
      for (const _ of [...drizzleInserts, ...sqlInserts]) sites.push(relative(SRC, file).split(sep).join('/'));
    }
    expect(sites).toEqual(['modules/identity/invitations.service.ts']);

    const service = readFileSync(join(SRC, 'modules', 'identity', 'invitations.service.ts'), 'utf8');
    const create = service.slice(service.indexOf('async create('), service.indexOf('async list('));
    expect(create).toContain('.insert(inv)');
    // The advisory lock is the first statement of the creation transaction.
    const firstStatement = create.slice(create.indexOf('this.db.transaction(')).match(/await tx\.\w+\(([^)]*)/);
    expect(firstStatement?.[0]).toContain('tx.execute(sql`select pg_advisory_xact_lock(');
    expect(create).not.toMatch(/pg_advisory_lock\(/);
  });
});
