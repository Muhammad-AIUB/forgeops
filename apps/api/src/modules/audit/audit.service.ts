import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import { boundedTransaction, CONTROL_PLANE_WRITE_BOUNDS } from '../../common/database/bounded-transaction';
import { DRIZZLE, PG_POOL, type Database, type DbOrTx } from '../../common/database/database.module';
import type { ActorRef } from '../../common/auth/auth-user';
import { auditEvents } from './audit.schema';

export interface AuditRecordInput {
  /**
   * Workspace the event belongs to (ADR-027). Required so no call site can forget it; null only for platform events
   * outside any workspace (unknown-email sign-in, unmatched invitation token, operator commands).
   */
  workspaceId: string | null;
  actor: ActorRef | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  outcome?: 'success' | 'failure' | 'denied';
  severity?: 'info' | 'warning' | 'security';
  requestId?: string | null;
  metadata?: Record<string, unknown>;
}

const SENSITIVE_KEY = /pass(word)?|secret|token|cookie|authorization|hash|signature|private/i;
const MAX_METADATA_BYTES = 8 * 1024;

/** Removes sensitive keys and bounds size; audit records never contain secrets or tokens. */
export function sanitizeMetadata(input: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!input) return {};
  const clean = (value: unknown, depth: number): unknown => {
    if (depth > 4) return '[truncated]';
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => clean(v, depth + 1));
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = SENSITIVE_KEY.test(k) ? '[redacted]' : clean(v, depth + 1);
      }
      return out;
    }
    if (typeof value === 'string' && value.length > 1000) return `${value.slice(0, 1000)}…`;
    return value;
  };
  const result = clean(input, 0) as Record<string, unknown>;
  return JSON.stringify(result).length > MAX_METADATA_BYTES ? { truncated: true } : result;
}

/**
 * Audit module public interface. Other modules call `record()`; nothing can update or delete events.
 * Pass a transaction handle to make the audit write atomic with the business change.
 */
@Injectable()
export class AuditService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
  ) {}

  /**
   * `record()` with the Control Plane Worker's write bounds (statement, lock and idle timeouts, hard deadline):
   * for the dispatch activity, which must not wait on a hung database after a job may have run.
   */
  async recordBounded(input: AuditRecordInput): Promise<void> {
    await boundedTransaction(this.pool, CONTROL_PLANE_WRITE_BOUNDS, (tx) => this.record(input, tx));
  }

  async record(input: AuditRecordInput, tx?: DbOrTx): Promise<void> {
    await (tx ?? this.db).insert(auditEvents).values({
      workspaceId: input.workspaceId,
      actorId: input.actor?.id ?? null,
      actorName: input.actor?.name ?? null,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId ?? null,
      outcome: input.outcome ?? 'success',
      severity: input.severity ?? 'info',
      requestId: input.requestId ?? null,
      metadata: sanitizeMetadata(input.metadata),
    });
  }
}
