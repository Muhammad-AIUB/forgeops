import { useNavigate } from 'react-router';
import { Bell, CheckCheck } from 'lucide-react';
import type { NotificationDto } from '@forgeops/contracts';
import { useMarkAllNotificationsRead, useMarkNotificationRead, useNotifications, useUnreadCount } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { errorMessage } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import { toPage, useUrlState } from '../../lib/hooks';
import { Button } from '../../components/ui/Button';
import { PageHeader } from '../../components/ui/PageHeader';
import { Pagination } from '../../components/ui/Pagination';
import { EmptyState, ErrorState, LoadingBlock } from '../../components/ui/States';
import { ChipGroup } from '../../components/ui/Tabs';
import { useToast } from '../../components/ui/Toast';
import { safeNotificationLink } from '../../components/layout/NotificationsBell';
import { cn } from '../../lib/format';

const PAGE_SIZE = 25;

export function NotificationsPage() {
  usePageMeta('Notifications');
  const [state, set] = useUrlState({ filter: 'all', page: '1' });
  const page = toPage(state.page);
  const unreadOnly = state.filter === 'unread';
  const list = useNotifications({ page, pageSize: PAGE_SIZE, unread: unreadOnly ? 'true' : undefined });
  const unread = useUnreadCount();
  const markRead = useMarkNotificationRead();
  const markAll = useMarkAllNotificationsRead();
  const navigate = useNavigate();
  const toast = useToast();

  function open(n: NotificationDto) {
    if (!n.readAt) markRead.mutate(n.id);
    const link = safeNotificationLink(n.link);
    if (link) navigate(link);
  }

  return (
    <>
      <PageHeader
        title="Notifications"
        description="Execution outcomes, approval requests and system health changes."
        actions={
          <Button
            icon={<CheckCheck size={14} />}
            disabled={(unread.data ?? 0) === 0}
            disabledReason="No unread notifications"
            loading={markAll.isPending}
            onClick={() =>
              markAll.mutate(undefined, {
                onSuccess: () => toast.success('All notifications marked as read.'),
                onError: (e) => toast.error(errorMessage(e)),
              })
            }
          >
            Mark all read
          </Button>
        }
      />
      <div className="rounded-md border border-border bg-surface">
        <div className="border-b border-border px-3 py-2.5">
          <ChipGroup
            label="Filter notifications"
            value={unreadOnly ? 'unread' : 'all'}
            onChange={(v) => set({ filter: v })}
            options={[
              { value: 'all', label: 'All' },
              { value: 'unread', label: `Unread${unread.data ? ` (${unread.data})` : ''}` },
            ]}
          />
        </div>
        {list.isPending ? (
          <div className="p-4">
            <LoadingBlock label="Loading notifications" />
          </div>
        ) : list.isError ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : list.data.items.length === 0 ? (
          <EmptyState icon={<Bell size={22} />} title={unreadOnly ? 'No unread notifications' : 'No notifications yet'} />
        ) : (
          <>
            <ul className="divide-y divide-border">
              {list.data.items.map((n) => {
                const link = safeNotificationLink(n.link);
                return (
                  <li key={n.id} className="flex flex-wrap items-start gap-3 px-4 py-3">
                    <span aria-hidden="true" className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', n.readAt ? 'bg-transparent' : 'bg-accent')} />
                    <div className="min-w-0 flex-1">
                      <p className={cn('text-[13px]', n.readAt ? 'text-muted' : 'font-semibold text-fg')}>
                        {n.title}
                        {!n.readAt ? <span className="sr-only"> (unread)</span> : null}
                      </p>
                      <p className="text-[13px] text-muted">{n.body}</p>
                      <p className="mt-0.5 font-mono text-[11px] text-subtle">
                        {n.kind} · {formatDateTime(n.createdAt)}
                      </p>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      {link ? (
                        <Button size="sm" onClick={() => open(n)}>
                          Open
                        </Button>
                      ) : null}
                      {!n.readAt ? (
                        <Button size="sm" variant="ghost" onClick={() => markRead.mutate(n.id, { onError: (e) => toast.error(errorMessage(e)) })}>
                          Mark read
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="border-t border-border">
              <Pagination page={page} pageSize={PAGE_SIZE} total={list.data.total} onPageChange={(p) => set({ page: String(p) })} />
            </div>
          </>
        )}
      </div>
    </>
  );
}
