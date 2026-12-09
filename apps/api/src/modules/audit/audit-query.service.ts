import { Inject, Injectable } from '@nestjs/common';
import { and, count, desc, eq, gte, lte, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { AuditEventDto, listAuditEventsQuerySchema, Page } from '@forgeops/contracts';
import { DRIZZLE, type Database } from '../../common/database/database.module';
import { AppError } from '../../common/errors/app-error';
import { offsetOf, toPage } from '../../common/http/pagination';
import { auditEvents, type AuditEventRow } from './audit.schema';
import { sanitizeMetadata } from './audit.service';

export type ListAuditEventsQuery = z.output<typeof listAuditEventsQuerySchema>;

export function toAuditEventDto(row: AuditEventRow): AuditEventDto {
  return {
    id: row.id,
    occurredAt: row.occurredAt.toISOString(),
    actorId: row.actorId,
    actorName: row.actorName,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    outcome: row.outcome,
    severity: row.severity,
    requestId: row.requestId,
    // Already sanitised on write; re-applied on read as defence in depth.
    metadata: sanitizeMetadata(row.metadata),
  };
}

/** Read-only access to the append-only audit history (Feature 11). There is no update or delete path. */
@Injectable()
export class AuditQueryService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  /** Events of one workspace only (ADR-027); platform events with no workspace are never listed. */
  async list(workspaceId: string, query: ListAuditEventsQuery): Promise<Page<AuditEventDto>> {
    const from = query.from ? new Date(query.from) : undefined;
    const to = query.to ? new Date(query.to) : undefined;
    if (from && to && from.getTime() > to.getTime()) {
      throw AppError.badRequest('VALIDATION_FAILED', 'The request is invalid.', [{ path: 'from', message: '`from` must not be after `to`' }]);
    }

    const conditions: SQL[] = [eq(auditEvents.workspaceId, workspaceId)];
    if (query.actorId) conditions.push(eq(auditEvents.actorId, query.actorId));
    if (query.action) conditions.push(eq(auditEvents.action, query.action));
    if (query.targetType) conditions.push(eq(auditEvents.targetType, query.targetType));
    if (query.targetId) conditions.push(eq(auditEvents.targetId, query.targetId));
    if (query.severity) conditions.push(eq(auditEvents.severity, query.severity));
    if (from) conditions.push(gte(auditEvents.occurredAt, from));
    if (to) conditions.push(lte(auditEvents.occurredAt, to));
    const where = and(...conditions);

    const [rows, totals] = await Promise.all([
      this.db
        .select()
        .from(auditEvents)
        .where(where)
        .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
        .limit(query.pageSize)
        .offset(offsetOf(query.page, query.pageSize)),
      this.db.select({ total: count() }).from(auditEvents).where(where),
    ]);
    return toPage(rows.map(toAuditEventDto), totals[0]?.total ?? 0, query.page, query.pageSize);
  }
}
