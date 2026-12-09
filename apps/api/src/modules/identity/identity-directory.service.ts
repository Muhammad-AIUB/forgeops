import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import type { Role } from '@forgeops/contracts';
import { DRIZZLE, type Database } from '../../common/database/database.module';
import { users } from './identity.schema';

export interface UserSummary {
  id: string;
  displayName: string;
  email: string;
  role: Role;
  active: boolean;
}

/**
 * Identity module public interface for other modules: read-only user lookups.
 * Other modules never query the users table directly (ADR-003).
 */
@Injectable()
export class IdentityDirectoryService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  async getUserSummaries(ids: readonly string[]): Promise<Map<string, UserSummary>> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return new Map();
    const rows = await this.db
      .select({ id: users.id, displayName: users.displayName, email: users.email, role: users.role, active: users.active })
      .from(users)
      .where(inArray(users.id, unique));
    return new Map(rows.map((r) => [r.id, r]));
  }

  async getUserSummary(id: string): Promise<UserSummary | null> {
    return (await this.getUserSummaries([id])).get(id) ?? null;
  }

  /** Active users with the role in one workspace (ADR-027); never users of another workspace. */
  async listActiveUserIdsByRole(workspaceId: string, role: Role): Promise<string[]> {
    const rows = await this.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.workspaceId, workspaceId), eq(users.role, role), eq(users.active, true)));
    return rows.map((r) => r.id);
  }
}
