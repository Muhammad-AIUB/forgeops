import { Play } from 'lucide-react';
import { EXECUTION_STATUSES, type ExecutionStatus } from '@forgeops/contracts';
import { useExecutions, useWorkflows } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { toPage, useUrlState } from '../../lib/hooks';
import { ButtonLink } from '../../components/ui/Button';
import { Select } from '../../components/ui/Form';
import { PageHeader } from '../../components/ui/PageHeader';
import { Pagination } from '../../components/ui/Pagination';
import { EmptyState, ErrorState } from '../../components/ui/States';
import { ChipGroup } from '../../components/ui/Tabs';
import { ExecutionsTable } from '../../components/domain/ExecutionsTable';
import { EXECUTION_STATUS_META, TONE_TEXT } from '../../components/domain/status';

const PAGE_SIZE = 25;

export function ExecutionsListPage() {
  usePageMeta('Executions');
  const [state, set] = useUrlState({ status: '', workflowId: '', order: 'desc', page: '1' });
  const page = toPage(state.page);
  const status = (EXECUTION_STATUSES as readonly string[]).includes(state.status) ? (state.status as ExecutionStatus) : undefined;
  const workflows = useWorkflows({ page: 1, pageSize: 100, archived: 'all', sort: 'name', order: 'asc' });
  const order = state.order === 'asc' ? 'asc' : 'desc';
  const query = useExecutions({
    page,
    pageSize: PAGE_SIZE,
    status,
    workflowId: state.workflowId || undefined,
    sort: 'createdAt',
    order,
  });
  const filtered = !!status || !!state.workflowId;

  return (
    <>
      <PageHeader title="Executions" description="Every run is pinned to a published workflow version." />
      <div className="rounded-md border border-border bg-surface">
        <div className="space-y-2.5 border-b border-border px-3 py-2.5">
          <ChipGroup<'' | ExecutionStatus>
            label="Filter by status"
            value={status ?? ''}
            onChange={(v) => set({ status: v })}
            options={[
              { value: '', label: 'All' },
              ...EXECUTION_STATUSES.map((s) => {
                const { Icon, label, tone } = EXECUTION_STATUS_META[s];
                return {
                  value: s,
                  label: (
                    <>
                      <Icon size={12} className={TONE_TEXT[tone]} aria-hidden />
                      {label}
                    </>
                  ),
                };
              }),
            ]}
          />
          <Select aria-label="Filter by workflow" className="w-full sm:w-72" value={state.workflowId} onChange={(e) => set({ workflowId: e.target.value })}>
            <option value="">All workflows</option>
            {workflows.data?.items.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
                {w.archived ? ' (archived)' : ''}
              </option>
            ))}
          </Select>
        </div>
        {query.isError ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />
        ) : (
          <>
            <ExecutionsTable
              rows={query.data?.items}
              loading={query.isPending}
              sort={{ key: 'createdAt', order }}
              onSortChange={(s) => set({ order: s.order })}
              empty={
                <EmptyState
                  icon={<Play size={22} />}
                  title={filtered ? 'No executions match these filters' : 'No executions yet'}
                  description={filtered ? 'Clear the filters to see all executions.' : 'Open a workflow with a published version and choose Run.'}
                  action={filtered ? <ButtonLink to="/executions">Clear filters</ButtonLink> : <ButtonLink to="/workflows">Go to workflows</ButtonLink>}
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
