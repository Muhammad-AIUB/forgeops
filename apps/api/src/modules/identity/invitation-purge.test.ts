import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatPurgeReport, parsePurgeArgs, PURGE_USAGE } from './invitation-purge';

describe('invitation purge command (ADR-026 §2.2)', () => {
  it('is a dry run unless --apply is given', () => {
    expect(parsePurgeArgs([])).toEqual({ kind: 'run', apply: false });
    expect(parsePurgeArgs(['--apply'])).toEqual({ kind: 'run', apply: true });
    expect(parsePurgeArgs(['--apply', '--apply'])).toEqual({ kind: 'run', apply: true });
    expect(parsePurgeArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parsePurgeArgs(['-h'])).toEqual({ kind: 'help' });
  });

  it('rejects anything else, without echoing the argument', () => {
    for (const argv of [['--aply'], ['apply'], ['--apply', '--force'], ['--apply=true'], ['--older-than=1d']]) {
      expect(parsePurgeArgs(argv), argv.join(' ')).toEqual({
        kind: 'error',
        message: 'Unknown argument. Only --apply and --help are accepted.',
      });
    }
  });

  it('reports counts and the cutoff only', () => {
    const cutoff = '2025-12-09T10:00:00.000Z';
    expect(formatPurgeReport({ applied: false, count: 3, cutoff })).toBe(
      'Dry run: 3 invitation records became terminal before 2025-12-09T10:00:00.000Z and are eligible for deletion.\n' +
        'Nothing was changed. Run again with --apply to delete them.',
    );
    expect(formatPurgeReport({ applied: true, count: 1, cutoff })).toBe(
      'Deleted 1 invitation record that became terminal before 2025-12-09T10:00:00.000Z.\n' +
        'Recorded audit event member.invitations_purged. Pending invitations and audit events were not touched.',
    );
    expect(PURGE_USAGE).toContain('npm run invitations:purge -w @forgeops/api');
  });

  it('is wired as the npm script the ADR names, running the built entry point', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['invitations:purge']).toBe('node --env-file=.env dist/common/database/purge-invitations.js');
    const entry = readFileSync(join(__dirname, '..', '..', 'common', 'database', 'purge-invitations.ts'), 'utf8');
    expect(entry).toContain('runInvitationPurgeCommand(process.argv.slice(2)');
  });
});
