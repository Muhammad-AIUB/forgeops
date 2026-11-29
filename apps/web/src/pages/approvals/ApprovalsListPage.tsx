import { useMemo } from 'react';
import { Link } from 'react-router';
import { ShieldCheck } from 'lucide-react';
import { APPROVAL_STATUSES, type ApprovalDto, type ApprovalStatus } from '@forgeops/contracts';
import { useApprovals } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { formatCountdown, formatRelative, shortId } from '../../lib/format';
import { toPage, useNow, useUrlState } from '../../lib/hooks';
import { ButtonLink } from '../../components/ui/Button';
import { PageHeader } from '../../components/ui/PageHeader';
import { Pagination } from '../../components/ui/Pagination';
import { EmptyState, ErrorState } from '../../components/ui/States';
import { DataTable, type Column } from '../../components/ui/Table';
import { ChipGroup } from '../../components/ui/Tabs';
import { APPROVAL_STATUS_META, ApprovalStatusPill, RiskBadge, SimulatedBadge } from '../../components/domain/status';

const PAGE_SIZE = 25;

export function ApprovalsListPage() {
  usePageMeta('Approvals');
  // Pending is the default view: the inbox shows what needs a decision first.
  const [state, set] = useUrlState({ status: 'PENDING', page: '1' });
  const page = toPage(state.page);
  const status = (APPROVAL_STATUSES as readonly string[]).includes(state.status) ? (state.status as ApprovalStatus) : undefined;
  const query = useApprovals({ page, pageSize: PAGE_SIZE, status });
  const now = useNow(30_000);

  const rows = useMemo(() => {
    const items = query.data?.items;
    if (!items || status) return items;
    // In the "All" view keep pending approvals at the top of the page.
    return [...items].sort((a, b) => Number(b.status === 'PENDING') - Number(a.status === 'PENDING'));
  }, [query.data, status]);

  const columns: Column<ApprovalDto>[] = [
    {
      key: 'step',
      header: 'Step',
      cell: (a) => (
        <div className="min-w-0">
          <Link to={`/approvals/${a.id}`} className="font-medium text-fg hover:underline">
            {a.stepName}
          </Link>
          <div className="font-mono text-[11px] text-subtle">{a.activityType}</div>
        </div>
      ),
    },
    {
      key: 'workflow',
      header: 'Workflow',
      hideBelow: 'md',
      cell: (a) => (
        <div className="min-w-0">
          <span className="block truncate">
            {a.workflowName} <span className="font-mono text-xs text-subtle">v{a.versionNumber}</span>
          </span>
          <Link to={`/executions/${a.executionId}`} className="font-mono text-[11px] text-accent hover:underline">
            {shortId(a.executionId)}
          </Link>
        </div>
      ),
    },
    {
      key: 'risk',
      header: 'Risk',
      cell: (a) => (
        <div className="flex flex-wrap gap-1">
          <RiskBadge risk={a.risk} />
          {a.simulated ? <SimulatedBadge /> : null}
        </div>
      ),
    },
    { key: 'status', header: 'Status', cell: (a) => <ApprovalStatusPill status={a.status} /> },
    { key: 'requester', header: 'Requested by', hideBelow: 'lg', cell: (a) => <span className="text-muted">{a.requestedByName}</span> },
    {
      key: 'when',
      header: 'Requested',
      align: 'right',
      cell: (a) => (
        <div className="whitespace-nowrap text-right">
          <span className="tabular-nums text-muted">{formatRelative(a.requestedAt, now)}</span>
          {a.status === 'PENDING' ? (
            <span className="block text-[11px] tabular-nums text-subtle">
              {formatCountdown(a.expiresAt, now) ? `Expires in ${formatCountdown(a.expiresAt, now)}` : 'Expiry passed'}
            </span>
          ) : null}
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader title="Approvals" description="Sensitive steps wait here for an Owner who did not start the execution." />
      <div className="rounded-md border border-border bg-surface">
        <div className="border-b border-border px-3 py-2.5">
          <ChipGroup<string>
            label="Filter by approval status"
            value={status ?? 'ALL'}
            onChange={(v) => set({ status: v })}
            options={[
              ...APPROVAL_STATUSES.map((s) => ({ value: s, label: APPROVAL_STATUS_META[s].label })),
              { value: 'ALL', label: 'All' },
            ]}
          />
        </div>
        {query.isError ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />
        ) : (
          <>
            <DataTable
              caption="Approval requests"
              columns={columns}
              rows={rows}
              rowKey={(a) => a.id}
              loading={query.isPending}
              empty={
                <EmptyState
                  icon={<ShieldCheck size={22} />}
                  title={status === 'PENDING' ? 'Nothing is waiting for approval' : 'No approval requests match this filter'}
                  description={status === 'PENDING' ? 'Steps that need approval appear here while their execution waits.' : undefined}
                  action={status !== 'PENDING' ? <ButtonLink to="/approvals">Show pending</ButtonLink> : null}
                />
              }
            />
            {query.data && query.data.total > 0 ? (
              <div className="border-t border-border">
                <Pagination page={page} pageSize={PAGE_SIZE} total={query.data.total} onPageChange={(p) => set({ page: String(p) })} />
              </div>
            ) : null}
          </>
        )}
      </div>
    </>
  );
}
