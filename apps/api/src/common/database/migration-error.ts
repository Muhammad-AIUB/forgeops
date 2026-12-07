/**
 * The message to print when a migration run fails. Drizzle wraps a failing statement in a DrizzleQueryError whose own
 * message is the whole statement text; the database's message (for example the ADR-026 preflight's count-only error)
 * is in `cause`. Only the database message is returned, never the statement or bound values.
 */
export function migrationErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause: unknown = err.cause;
  if (cause instanceof Error && err.message.startsWith('Failed query:')) return cause.message;
  return err.message;
}
