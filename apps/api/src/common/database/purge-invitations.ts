import { loadConfig } from '../config/config';
import { runInvitationPurgeCommand } from '../../modules/identity/invitation-purge';

/**
 * Operator command: `npm run invitations:purge -w @forgeops/api [-- --apply]` (ADR-026 §2.2). Run from a trusted
 * machine, like migrations. Dry run by default; prints aggregate counts only.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  process.exitCode = await runInvitationPurgeCommand(process.argv.slice(2), {
    databaseUrl: config.DATABASE_URL,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}

main().catch((err: unknown) => {
  // Configuration errors name the missing setting; never print more than the first line.
  const message = err instanceof Error ? err.message : String(err);
  console.error('Invitation purge failed:', message.split('\n')[0]);
  process.exit(1);
});
