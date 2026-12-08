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
 * ADR-026 §7: direct member creation and invitation acceptance create users through one shared function,
 * `MembersService.insertMember`, so normalisation, the uniqueness check, unique-violation handling and the
 * `member.created` audit cannot drift apart. The only other insert is the bootstrap seed (first Owner on an empty
 * database, run from a trusted machine).
 */
describe('users insert path', () => {
  it('is inserted into from MembersService.insertMember and the bootstrap seed only', () => {
    const sites: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, 'utf8');
      const drizzleInserts = text.match(/\.insert\(\s*users\s*\)/g) ?? [];
      const sqlInserts = text.match(/insert\s+into\s+"?users"?\s*\(/gi) ?? [];
      for (const _ of [...drizzleInserts, ...sqlInserts]) sites.push(relative(SRC, file).split(sep).join('/'));
    }
    expect(sites.sort()).toEqual(['common/database/seed.ts', 'modules/identity/members.service.ts']);

    const members = readFileSync(join(SRC, 'modules', 'identity', 'members.service.ts'), 'utf8');
    const insertMember = members.slice(members.indexOf('async insertMember('), members.indexOf('async update('));
    expect(insertMember).toMatch(/\.insert\(\s*users\s*\)/);
    // Direct creation and acceptance both call it, inside their own transaction.
    expect(members.slice(members.indexOf('async create('), members.indexOf('async insertMember('))).toContain("this.insertMember(tx, ");
    const acceptance = readFileSync(join(SRC, 'modules', 'identity', 'invitation-acceptance.service.ts'), 'utf8');
    expect(acceptance).toContain('this.members.insertMember(');
    expect(acceptance).not.toMatch(/\.insert\(\s*users\s*\)|passwords\.hash\([^)]*\)[\s\S]*passwords\.hash\(/);
  });
});
