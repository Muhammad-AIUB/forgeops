import { Link } from 'react-router';
import { FolderKanban, Plus } from 'lucide-react';
import type { ProjectDto } from '@forgeops/contracts';
import { useProjects } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { useAuth } from '../../auth/AuthProvider';
import { formatRelative } from '../../lib/format';
import { toPage, useUrlState } from '../../lib/hooks';
import { Badge } from '../../components/ui/Badge';
import { ButtonLink } from '../../components/ui/Button';
import { Switch } from '../../components/ui/Form';
import { PageHeader } from '../../components/ui/PageHeader';
import { Pagination } from '../../components/ui/Pagination';
import { EmptyState, ErrorState } from '../../components/ui/States';
import { DataTable, type Column } from '../../components/ui/Table';
import { DebouncedSearch } from '../../components/domain/DebouncedSearch';
import { RepositoryCell } from './RepositoryInfo';

const PAGE_SIZE = 20;

export function ProjectsListPage() {
  usePageMeta('Projects');
  const { can } = useAuth();
  const [state, set] = useUrlState({ q: '', archived: 'false', sort: 'updatedAt', order: 'desc', page: '1' });
  const page = toPage(state.page);
  const query = useProjects({
    page,
    pageSize: PAGE_SIZE,
    q: state.q || undefined,
    archived: state.archived === 'all' ? 'all' : 'false',
    sort: state.sort as 'name' | 'createdAt' | 'updatedAt',
    order: state.order === 'asc' ? 'asc' : 'desc',
  });

  const columns: Column<ProjectDto>[] = [
    {
      key: 'name',
      header: 'Name',
      sortKey: 'name',
      cell: (p) => (
        <div className="min-w-0">
          <Link to={`/projects/${p.id}`} className="font-medium text-fg hover:underline">
            {p.name}
          </Link>
          <div className="font-mono text-[11px] text-subtle">{p.slug}</div>
        </div>
      ),
    },
    { key: 'repo', header: 'Repository', cell: (p) => <RepositoryCell project={p} />, hideBelow: 'md' },
    {
      key: 'state',
      header: 'State',
      cell: (p) => (p.archived ? <Badge>Archived</Badge> : <Badge tone="success">Active</Badge>),
    },
    {
      key: 'updatedAt',
      header: 'Updated',
      sortKey: 'updatedAt',
      align: 'right',
      cell: (p) => <span className="whitespace-nowrap tabular-nums text-muted">{formatRelative(p.updatedAt)}</span>,
    },
  ];

  const filtered = !!state.q || state.archived === 'all';

  return (
    <>
      <PageHeader
        title="Projects"
        description="Group workflows by the repository or service they operate on."
        actions={
          can('project:manage') ? (
            <ButtonLink to="/projects/new" variant="primary" icon={<Plus size={14} />}>
              New project
            </ButtonLink>
          ) : null
        }
      />
      <div className="rounded-md border border-border bg-surface">
        <div className="flex flex-wrap items-center gap-3 border-b border-border px-3 py-2.5">
          <DebouncedSearch value={state.q} onChange={(q) => set({ q })} label="Search projects" className="w-full sm:w-72" />
          <Switch label="Show archived" checked={state.archived === 'all'} onChange={(v) => set({ archived: v ? 'all' : 'false' })} />
        </div>
        {query.isError ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />
        ) : (
          <>
            <DataTable
              caption="Projects"
              columns={columns}
              rows={query.data?.items}
              rowKey={(p) => p.id}
              loading={query.isPending}
              sort={{ key: state.sort, order: state.order === 'asc' ? 'asc' : 'desc' }}
              onSortChange={(s) => set({ sort: s.key, order: s.order })}
              empty={
                <EmptyState
                  icon={<FolderKanban size={22} />}
                  title={filtered ? 'No projects match these filters' : 'No projects yet'}
                  description={filtered ? 'Clear the search or include archived projects.' : 'Create a project to group related workflows.'}
                  action={
                    filtered ? (
                      <ButtonLink to="/projects">Clear filters</ButtonLink>
                    ) : can('project:manage') ? (
                      <ButtonLink to="/projects/new" variant="primary" icon={<Plus size={14} />}>
                        New project
                      </ButtonLink>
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
    </>
  );
}
