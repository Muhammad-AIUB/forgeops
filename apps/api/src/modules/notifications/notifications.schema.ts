import { index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/** Per-user in-app notifications (ADR-022). Recipient is a stored user id, not a foreign key (ADR-003). */
export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    recipientId: uuid('recipient_id').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    link: text('link'),
    /** Prevents duplicate notifications when a publisher is retried (e.g. a Temporal activity retry). */
    dedupeKey: text('dedupe_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp('read_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('notifications_recipient_dedupe_uq').on(t.recipientId, t.dedupeKey),
    index('notifications_recipient_created_idx').on(t.recipientId, t.createdAt),
  ],
);

export type NotificationRow = typeof notifications.$inferSelect;
