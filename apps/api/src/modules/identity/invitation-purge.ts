import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { createDatabase, type Database } from '../../common/database/database.module';
import { migrationErrorMessage } from '../../common/database/migration-error';
import { AuditService } from '../audit/audit.service';
import { userInvitations as inv } from './identity.schema';
import { invitationRetentionExpiredSql } from './invitation-status';

/** Audit action recorded once per applied purge (ADR-026 §2.2, §9). */
export const INVITATIONS_PURGED_ACTION = 'member.invitations_purged';

/** Server-side limits for the apply transaction (SET LOCAL): a stuck row lock fails the run instead of hanging it. */
const APPLY_LOCK_TIMEOUT_MS = 5_000;
const APPLY_STATEMENT_TIMEOUT_MS = 120_000;

/** The retention cutoff by the database clock, as an ISO 8601 UTC string: rows terminal before it are eligible. */
const cutoffSql = sql<string>`to_char((now() - interval '1 year') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

export interface InvitationPurgeResult {
  applied: boolean;
  /** Eligible rows (dry run) or deleted rows (apply). Aggregate only: no row data ever leaves this function. */
  count: number;
  /** Rows that became terminal before this time (database clock minus one year) are eligible. */
  cutoff: string;
}

/**
 * Retention cleanup of invitation records (ADR-026 §2.2). Eligible rows are terminal (accepted, revoked or expired)
 * and became terminal more than one year ago, by the database clock (`invitationRetentionExpiredSql`); a pending row
 * never matches. Without `apply` nothing is written. With `apply` the delete and one `member.invitations_purged`
 * audit event (actor null, metadata `{ count, cutoff }`) commit together in one transaction. Running it again only
 * finds rows that have become eligible since, so repeated runs are safe. Audit events are never deleted.
 */
export async function purgeInvitations(db: Database, audit: AuditService, options: { apply: boolean }): Promise<InvitationPurgeResult> {
  if (!options.apply) {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int`, cutoff: cutoffSql })
      .from(inv)
      .where(invitationRetentionExpiredSql);
    return { applied: false, count: row?.count ?? 0, cutoff: row!.cutoff };
  }

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('lock_timeout', ${String(APPLY_LOCK_TIMEOUT_MS)}, true), set_config('statement_timeout', ${String(APPLY_STATEMENT_TIMEOUT_MS)}, true)`,
    );
    // now() is fixed for the whole transaction, so the cutoff reported and the rows deleted use the same clock.
    const clock = await tx.execute<{ cutoff: string }>(sql`select ${cutoffSql} as cutoff`);
    const deleted = await tx.delete(inv).where(invitationRetentionExpiredSql).returning({ id: inv.id });
    const result: InvitationPurgeResult = { applied: true, count: deleted.length, cutoff: clock.rows[0]!.cutoff };
    await audit.record(
      {
        // An operator command across all workspaces: a platform event that belongs to no workspace (ADR-027).
        workspaceId: null,
        actor: null,
        action: INVITATIONS_PURGED_ACTION,
        targetType: 'invitation',
        severity: 'security',
        metadata: { count: result.count, cutoff: result.cutoff },
      },
      tx,
    );
    return result;
  });
}

export const PURGE_USAGE = [
  'Usage: npm run invitations:purge -w @forgeops/api [-- --apply]',
  '',
  'Deletes invitation records that became terminal (accepted, revoked or expired) more than one year ago',
  '(ADR-026 §2.2). Pending invitations are never deleted. Audit events are never deleted.',
  '',
  '  (no option)  Dry run: report how many records are eligible. Nothing is changed.',
  '  --apply      Delete the eligible records in one transaction and record member.invitations_purged.',
  '  --help       Show this help.',
].join('\n');

export type PurgeArgs = { kind: 'run'; apply: boolean } | { kind: 'help' } | { kind: 'error'; message: string };

/** Only `--apply` and `--help` are accepted; anything else is an error, so a typo never runs an unintended mode. */
export function parsePurgeArgs(argv: readonly string[]): PurgeArgs {
  let apply = false;
  for (const arg of argv) {
    if (arg === '--apply') apply = true;
    else if (arg === '--help' || arg === '-h') return { kind: 'help' };
    // Never echo the argument itself: it is operator input and could be anything.
    else return { kind: 'error', message: 'Unknown argument. Only --apply and --help are accepted.' };
  }
  return { kind: 'run', apply };
}

/** The operator-facing report: counts and the cutoff only, never an email, token, hash or id. */
export function formatPurgeReport(result: InvitationPurgeResult): string {
  const noun = result.count === 1 ? 'invitation record' : 'invitation records';
  if (!result.applied) {
    return [
      `Dry run: ${result.count} ${noun} became terminal before ${result.cutoff} and are eligible for deletion.`,
      'Nothing was changed. Run again with --apply to delete them.',
    ].join('\n');
  }
  return [
    `Deleted ${result.count} ${noun} that became terminal before ${result.cutoff}.`,
    `Recorded audit event ${INVITATIONS_PURGED_ACTION}. Pending invitations and audit events were not touched.`,
  ].join('\n');
}

export interface PurgeCommandIo {
  databaseUrl: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Runs the command and returns its exit code: 0 success, 1 failure, 2 usage error. */
export async function runInvitationPurgeCommand(argv: readonly string[], io: PurgeCommandIo): Promise<number> {
  const args = parsePurgeArgs(argv);
  if (args.kind === 'help') {
    io.out(PURGE_USAGE);
    return 0;
  }
  if (args.kind === 'error') {
    io.err(args.message);
    io.err(PURGE_USAGE);
    return 2;
  }
  const pool = new Pool({ connectionString: io.databaseUrl, max: 1 });
  try {
    const db = createDatabase(pool);
    const result = await purgeInvitations(db, new AuditService(db, pool), { apply: args.apply });
    io.out(formatPurgeReport(result));
    return 0;
  } catch (error) {
    // The database message only (no statement text); the apply transaction rolled back, so nothing was deleted.
    io.err(`Invitation purge failed: ${migrationErrorMessage(error).split('\n')[0]}`);
    if (args.apply) io.err('Nothing was deleted: the transaction was rolled back.');
    return 1;
  } finally {
    await pool.end();
  }
}
