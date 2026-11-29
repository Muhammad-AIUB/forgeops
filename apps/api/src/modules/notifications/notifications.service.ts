import { Inject, Injectable } from '@nestjs/common';
import type { NotificationKind } from '@forgeops/contracts';
import { DRIZZLE, type Database, type DbOrTx } from '../../common/database/database.module';
import { notifications } from './notifications.schema';

export interface PublishNotificationInput {
  recipientIds: readonly string[];
  kind: NotificationKind;
  title: string;
  body: string;
  link?: string | null;
  /** Stable per event, e.g. `execution.completed:<executionId>`. Retries with the same key are ignored. */
  dedupeKey: string;
}

/**
 * Notifications module public interface (ADR-022). In-app only: a notification is stored and shown in
 * the app; nothing is emailed or sent anywhere else.
 */
@Injectable()
export class NotificationsService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  async publish(input: PublishNotificationInput, tx?: DbOrTx): Promise<void> {
    const recipients = [...new Set(input.recipientIds)];
    if (recipients.length === 0) return;
    await (tx ?? this.db)
      .insert(notifications)
      .values(
        recipients.map((recipientId) => ({
          recipientId,
          kind: input.kind,
          title: input.title.slice(0, 200),
          body: input.body.slice(0, 1000),
          link: input.link ?? null,
          dedupeKey: input.dedupeKey,
        })),
      )
      .onConflictDoNothing({ target: [notifications.recipientId, notifications.dedupeKey] });
  }
}
