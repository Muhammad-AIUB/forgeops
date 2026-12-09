import { Algorithm, hash } from '@node-rs/argon2';
import { count } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { emailSchema, passwordSchema, displayNameSchema } from '@forgeops/contracts';
import { loadConfig } from '../config/config';
import { users, workspaces } from '../../modules/identity/identity.schema';
import { auditEvents } from '../../modules/audit/audit.schema';

/**
 * Optional operator bootstrap: creates a first workspace and its Owner on an empty database. Not needed for normal use,
 * since anyone can sign up and get their own workspace (ADR-027); kept for self-operated installations.
 * Reads BOOTSTRAP_OWNER_EMAIL, BOOTSTRAP_OWNER_PASSWORD and BOOTSTRAP_OWNER_NAME from the environment.
 * Does nothing if any user already exists. Never prints the password.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const email = emailSchema.parse(process.env.BOOTSTRAP_OWNER_EMAIL);
  const password = passwordSchema.parse(process.env.BOOTSTRAP_OWNER_PASSWORD);
  const displayName = displayNameSchema.parse(process.env.BOOTSTRAP_OWNER_NAME ?? 'Owner');

  const pool = new Pool({ connectionString: config.DATABASE_URL, max: 1 });
  try {
    const db = drizzle(pool);
    const [existing] = await db.select({ n: count() }).from(users);
    if ((existing?.n ?? 0) > 0) {
      console.log('Users already exist; nothing to seed.');
      return;
    }
    const passwordHash = await hash(password, { algorithm: Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
    const owner = await db.transaction(async (tx) => {
      const [workspace] = await tx.insert(workspaces).values({ name: 'Default workspace' }).returning({ id: workspaces.id });
      const [created] = await tx
        .insert(users)
        .values({ workspaceId: workspace!.id, email, displayName, passwordHash, role: 'OWNER' })
        .returning({ id: users.id });
      await tx.insert(auditEvents).values({
        workspaceId: workspace!.id,
        actorId: null,
        actorName: 'system',
        action: 'member.bootstrap_owner_created',
        targetType: 'user',
        targetId: created!.id,
        severity: 'security',
        metadata: { email },
      });
      return created;
    });
    console.log(`Created Owner account for ${email} (id ${owner!.id}).`);
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('Seed failed:', message.includes('BOOTSTRAP') ? message : message.split('\n')[0]);
  process.exit(1);
});
