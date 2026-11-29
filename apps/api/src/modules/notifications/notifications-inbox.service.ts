import { Inject, Injectable } from '@nestjs/common';
import { and, count, desc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { listNotificationsQuerySchema, NotificationDto, NotificationKind, Page } from '@forgeops/contracts';
import { DRIZZLE, type Database } from '../../common/database/database.module';
import { AppError } from '../../common/errors/app-error';
import { offsetOf, toPage } from '../../common/http/pagination';
import { notifications, type NotificationRow } from './notifications.schema';

export type ListNotificationsQuery = z.output<typeof listNotificationsQuerySchema>;

export function toNotificationDto(row: NotificationRow): NotificationDto {
  return {
    id: row.id,
    kind: row.kind as NotificationKind,
    title: row.title,
    body: row.body,
    link: row.link,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
  };
}

/**
 * The current user's own notification inbox (Feature 12). Every query is scoped to the recipient;
 * another user's notification is indistinguishable from a missing one (404).
 */
@Injectable()
export class NotificationsInboxService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  async list(userId: string, query: ListNotificationsQuery): Promise<Page<NotificationDto>> {
    const conditions: SQL[] = [eq(notifications.recipientId, userId)];
    if (query.unread === 'true') conditions.push(isNull(notifications.readAt));
    if (query.unread === 'false') conditions.push(sql`${notifications.readAt} is not null`);
    const where = and(...conditions);
    const [rows, totals] = await Promise.all([
      this.db
        .select()
        .from(notifications)
        .where(where)
        .orderBy(desc(notifications.createdAt), desc(notifications.id))
        .limit(query.pageSize)
        .offset(offsetOf(query.page, query.pageSize)),
      this.db.select({ total: count() }).from(notifications).where(where),
    ]);
    return toPage(rows.map(toNotificationDto), totals[0]?.total ?? 0, query.page, query.pageSize);
  }

  async unreadCount(userId: string): Promise<{ count: number }> {
    const [row] = await this.db
      .select({ total: count() })
      .from(notifications)
      .where(and(eq(notifications.recipientId, userId), isNull(notifications.readAt)));
    return { count: row?.total ?? 0 };
  }

  /** Idempotent: an already-read notification keeps its original readAt. */
  async markRead(userId: string, id: string): Promise<NotificationDto> {
    const [row] = await this.db
      .update(notifications)
      .set({ readAt: sql`coalesce(${notifications.readAt}, now())` })
      .where(and(eq(notifications.id, id), eq(notifications.recipientId, userId)))
      .returning();
    if (!row) throw AppError.notFound('Notification');
    return toNotificationDto(row);
  }

  async markAllRead(userId: string): Promise<{ updated: number }> {
    const rows = await this.db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.recipientId, userId), isNull(notifications.readAt)))
      .returning({ id: notifications.id });
    return { updated: rows.length };
  }
}
