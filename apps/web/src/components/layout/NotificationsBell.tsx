import { useId, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { Bell, CheckCheck } from 'lucide-react';
import type { NotificationDto } from '@forgeops/contracts';
import { useMarkAllNotificationsRead, useMarkNotificationRead, useNotifications, useUnreadCount } from '../../api/queries';
import { cn, formatRelative } from '../../lib/format';
import { errorMessage } from '../../lib/api';
import { useDismiss } from '../ui/DropdownMenu';
import { Button } from '../ui/Button';
import { Skeleton } from '../ui/States';
import { useToast } from '../ui/Toast';

/** Only follow in-app links from notifications. */
export function safeNotificationLink(link: string | null): string | null {
  if (!link || !link.startsWith('/') || link.startsWith('//')) return null;
  return link;
}

export function NotificationRow({ n, onOpen }: { n: NotificationDto; onOpen: (n: NotificationDto) => void }) {
  const unread = !n.readAt;
  return (
    <button
      type="button"
      onClick={() => onOpen(n)}
      className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left hover:bg-surface-2 focus-visible:bg-surface-2"
    >
      <span
        aria-hidden="true"
        className={cn('mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full', unread ? 'bg-accent' : 'bg-transparent')}
      />
      <span className="min-w-0 flex-1">
        <span className={cn('block truncate text-[13px]', unread ? 'font-semibold text-fg' : 'text-muted')}>
          {n.title}
          {unread ? <span className="sr-only"> (unread)</span> : null}
        </span>
        <span className="line-clamp-2 block text-xs text-muted">{n.body}</span>
        <span className="mt-0.5 block text-[11px] text-subtle">{formatRelative(n.createdAt)}</span>
      </span>
    </button>
  );
}

export function NotificationsBell() {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const unread = useUnreadCount();
  const list = useNotifications({ page: 1, pageSize: 8 }, open);
  const markRead = useMarkNotificationRead();
  const markAll = useMarkAllNotificationsRead();
  const navigate = useNavigate();
  const toast = useToast();
  const count = unread.data ?? 0;

  useDismiss(open, () => setOpen(false), [buttonRef, panelRef]);

  function openNotification(n: NotificationDto) {
    if (!n.readAt) markRead.mutate(n.id);
    setOpen(false);
    const link = safeNotificationLink(n.link);
    if (link) navigate(link);
  }

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        aria-label={count > 0 ? `Notifications, ${count} unread` : 'Notifications'}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        className="relative inline-flex h-8 w-8 items-center justify-center rounded-md text-muted hover:bg-surface-2 hover:text-fg"
      >
        <Bell size={16} />
        {count > 0 ? (
          <span
            aria-hidden="true"
            className="absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold tabular-nums text-accent-fg"
          >
            {count > 99 ? '99+' : count}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label="Recent notifications"
          className="absolute right-0 top-full z-40 mt-1 w-[min(360px,calc(100vw-1.5rem))] rounded-md border border-border bg-surface shadow-[var(--shadow-overlay)]"
        >
          <div className="flex items-center justify-between border-b border-border px-3 py-2">
            <p className="text-[13px] font-semibold">Notifications</p>
            <Button
              size="sm"
              variant="ghost"
              icon={<CheckCheck size={14} />}
              disabled={count === 0}
              loading={markAll.isPending}
              onClick={() => markAll.mutate(undefined, { onError: (e) => toast.error(errorMessage(e)) })}
            >
              Mark all read
            </Button>
          </div>
          <div className="max-h-96 divide-y divide-border overflow-y-auto">
            {list.isPending ? (
              <div className="space-y-3 p-3" role="status" aria-label="Loading notifications">
                <Skeleton className="h-3 w-3/4" />
                <Skeleton className="h-3 w-1/2" />
                <Skeleton className="h-3 w-2/3" />
              </div>
            ) : list.isError ? (
              <p className="p-3 text-[13px] text-danger" role="alert">
                {errorMessage(list.error)}
              </p>
            ) : list.data.items.length === 0 ? (
              <p className="p-6 text-center text-[13px] text-muted">You have no notifications.</p>
            ) : (
              list.data.items.map((n) => <NotificationRow key={n.id} n={n} onOpen={openNotification} />)
            )}
          </div>
          <div className="border-t border-border px-3 py-2 text-right">
            <Link to="/notifications" onClick={() => setOpen(false)} className="text-[13px] font-medium text-accent hover:underline">
              View all notifications
            </Link>
          </div>
        </div>
      ) : null}
    </div>
  );
}
