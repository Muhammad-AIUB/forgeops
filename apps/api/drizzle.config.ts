import { defineConfig } from 'drizzle-kit';

// Generates reviewable SQL migrations from every module's schema file (ADR-014).
// Never use `drizzle-kit push` against a shared database.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/modules/*/*.schema.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL ?? 'postgres://forgeops:forgeops@localhost:5432/forgeops' },
  strict: true,
  verbose: true,
});
