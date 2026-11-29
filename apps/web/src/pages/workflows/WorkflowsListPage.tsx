import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Plus, Workflow } from 'lucide-react';
import type { WorkflowSummaryDto } from '@forgeops/contracts';
import { useProjects, useWorkflows } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { useAuth } from '../../auth/AuthProvider';
import { formatRelative } from '../../lib/format';
import { toPage, useUrlState } from '../../lib/hooks';
import { Badge } from '../../components/ui/Badge';
import { Button, ButtonLink } from '../../components/ui/Button';
import { Select, Switch } from '../../components/ui/Form';
import { PageHeader } from '../../components/ui/PageHeader';
import { Pagination } from '../../components/ui/Pagination';
import { EmptyState, ErrorState } from '../../components/ui/States';
import { DataTable, type Column } from '../../components/ui/Table';
import { DebouncedSearch } from '../../components/domain/DebouncedSearch';
import { CreateWorkflowDialog } from './WorkflowDialogs';

const PAGE_SIZE = 20;

export function WorkflowsListPage() {
  usePageMeta('Workflows');
  const { can } = useAuth();
  const [search, setSearch] = useSearchParams();
  const [state, set] = useUrlState({ q: '', projectId: '', archived: 'false', sort: 'updatedAt', order: 'desc', page: '1' });
  const [createOpen, setCreateOpen] = useState(search.get('new') === '1' && can('workflow:create'));
  const page = toPage(state.page);
  const projects = useProjects({ page: 1, pageSize: 100, archived: 'false', sort: 'name', order: 'asc' });
  const order = state.order === 'asc' ? 'asc' : 'desc';
  const query = useWorkflows({
    page,
    pageSize: PAGE_SIZE,
    q: state.q || undefined,
    projectId: state.projectId || undefined,
    archived: state.archived === 'all' ? 'all' : 'false',
    sort: state.sort as 'name' | 'createdAt' | 'updatedAt',
    order,
  });

  function closeCreate() {
    setCreateOpen(false);
    if (search.has('new')) {
      const next = new URLSearchParams(search);
      next.delete('new');
      setSearch(next, { replace: true });
    }
  }

  const columns: Column<WorkflowSummaryDto>[] = [
    {
      key: 'name',
      header: 'Name',
      sortKey: 'name',
      cell: (w) => (
        <div className="min-w-0">
          <Link to={`/workflows/${w.id}`} className="font-medium text-fg hover:underline">
            {w.name}
          </Link>
          {w.description ? <p className="max-w-md truncate text-xs text-subtle">{w.description}</p> : null}
        </div>
      ),
    },
    {
      key: 'project',
      header: 'Project',
      hideBelow: 'md',
      cell: (w) =>
        w.projectId ? (
          <Link to={`/projects/${w.projectId}`} className="text-muted hover:underline">
            {w.projectName ?? 'Project'}
          </Link>
        ) : (
          <span className="text-subtle">—</span>
        ),
    },
    {
      key: 'version',
      header: 'Version',
      cell: (w) => (
        <div className="flex flex-wrap items-center gap-1">
          {w.latestPublishedVersionNumber ? <Badge mono>v{w.latestPublishedVersionNumber}</Badge> : <Badge>Unpublished</Badge>}
          {w.hasDraft ? <Badge tone="info">Draft</Badge> : null}
          {w.archived ? <Badge>Archived</Badge> : null}
        </div>
      ),
    },
    { key: 'steps', header: 'Steps', align: 'right', hideBelow: 'sm', cell: (w) => <span className="tabular-nums text-muted">{w.stepCount}</span> },
    {
      key: 'updatedAt',
      header: 'Updated',
      sortKey: 'updatedAt',
      align: 'right',
      cell: (w) => <span className="whitespace-nowrap tabular-nums text-muted">{formatRelative(w.updatedAt)}</span>,
    },
  ];

  const filtered = !!state.q || !!state.projectId || state.archived === 'all';

  return (
    <>
      <PageHeader
        title="Workflows"
        description="Versioned, sequential workflows built from allowlisted activities."
        actions={
          can('workflow:create') ? (
            <Button variant="primary" icon={<Plus size={14} />} onClick={() => setCreateOpen(true)}>
              New workflow
            </Button>
          ) : null
        }
      />
      <div className="rounded-md border border-border bg-surface">
        <div className="flex flex-wrap items-center gap-3 border-b border-border px-3 py-2.5">
          <DebouncedSearch value={state.q} onChange={(q) => set({ q })} label="Search workflows" className="w-full sm:w-64" />
          <Select aria-label="Filter by project" className="w-full sm:w-48" value={state.projectId} onChange={(e) => set({ projectId: e.target.value })}>
            <option value="">All projects</option>
            {projects.data?.items.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Sort workflows"
            className="w-full sm:w-44"
            value={`${state.sort}:${order}`}
            onChange={(e) => {
              const [sort, o] = e.target.value.split(':');
              set({ sort: sort ?? 'updatedAt', order: o ?? 'desc' });
            }}
          >
            <option value="updatedAt:desc">Recently updated</option>
            <option value="createdAt:desc">Newest first</option>
            <option value="createdAt:asc">Oldest first</option>
            <option value="name:asc">Name A–Z</option>
            <option value="name:desc">Name Z–A</option>
          </Select>
          <Switch label="Show archived" checked={state.archived === 'all'} onChange={(v) => set({ archived: v ? 'all' : 'false' })} />
        </div>
        {query.isError ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />
        ) : (
          <>
            <DataTable
              caption="Workflows"
              columns={columns}
              rows={query.data?.items}
              rowKey={(w) => w.id}
              loading={query.isPending}
              sort={{ key: state.sort, order }}
              onSortChange={(s) => set({ sort: s.key, order: s.order })}
              empty={
                <EmptyState
                  icon={<Workflow size={22} />}
                  title={filtered ? 'No workflows match these filters' : 'No workflows yet'}
                  description={filtered ? 'Try a different search or project.' : 'Create a workflow, add steps from the Activity Registry and publish a version.'}
                  action={
                    filtered ? (
                      <ButtonLink to="/workflows">Clear filters</ButtonLink>
                    ) : can('workflow:create') ? (
                      <Button variant="primary" icon={<Plus size={14} />} onClick={() => setCreateOpen(true)}>
                        New workflow
                      </Button>
                    ) : null
                  }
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
      <CreateWorkflowDialog open={createOpen} onClose={closeCreate} defaultProjectId={state.projectId || undefined} />
    </>
  );
}
