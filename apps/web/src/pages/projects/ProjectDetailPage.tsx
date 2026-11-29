import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { Archive, ArchiveRestore, Pencil, Workflow } from 'lucide-react';
import { useProject, useProjectArchive, useWorkflows } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { useAuth } from '../../auth/AuthProvider';
import { errorMessage } from '../../lib/api';
import { formatDateTime, formatRelative } from '../../lib/format';
import { Badge } from '../../components/ui/Badge';
import { Button, ButtonLink } from '../../components/ui/Button';
import { ConfirmDialog } from '../../components/ui/Dialog';
import { PageHeader } from '../../components/ui/PageHeader';
import { KeyValue, Panel } from '../../components/ui/Panel';
import { EmptyState, ErrorState, LoadingBlock } from '../../components/ui/States';
import { useToast } from '../../components/ui/Toast';
import { RepositoryDetails } from './RepositoryInfo';

export function ProjectDetailPage() {
  const { projectId = '' } = useParams();
  const { can } = useAuth();
  const project = useProject(projectId);
  const workflows = useWorkflows({ page: 1, pageSize: 50, projectId, archived: 'false', sort: 'updatedAt', order: 'desc' }, !!projectId);
  const archive = useProjectArchive(projectId);
  const toast = useToast();
  const [confirm, setConfirm] = useState<'archive' | 'restore' | null>(null);
  usePageMeta(project.data?.name ?? 'Project', [{ label: 'Projects', to: '/projects' }]);

  if (project.isPending) return <LoadingBlock label="Loading project" />;
  if (project.isError) {
    return (
      <div className="rounded-md border border-border bg-surface">
        <ErrorState error={project.error} onRetry={() => void project.refetch()} />
      </div>
    );
  }
  const p = project.data;

  function runArchive() {
    if (!confirm) return;
    const action = confirm;
    archive.mutate(action, {
      onSuccess: () => {
        toast.success(action === 'archive' ? 'Project archived.' : 'Project restored.');
        setConfirm(null);
      },
      onError: (e) => {
        toast.error(errorMessage(e));
        setConfirm(null);
      },
    });
  }

  return (
    <>
      <PageHeader
        title={p.name}
        description={p.description || undefined}
        meta={
          <>
            <span className="font-mono">{p.slug}</span>
            {p.archived ? <Badge>Archived</Badge> : <Badge tone="success">Active</Badge>}
          </>
        }
        actions={
          can('project:manage') ? (
            <>
              <ButtonLink to={`/projects/${p.id}/edit`} icon={<Pencil size={14} />}>
                Edit
              </ButtonLink>
              {p.archived ? (
                <Button icon={<ArchiveRestore size={14} />} onClick={() => setConfirm('restore')}>
                  Restore
                </Button>
              ) : (
                <Button variant="danger-ghost" icon={<Archive size={14} />} onClick={() => setConfirm('archive')}>
                  Archive
                </Button>
              )}
            </>
          ) : null
        }
      />
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <Panel title="Repository">
            <RepositoryDetails project={p} />
          </Panel>
          <Panel
            title="Workflows"
            flush
            actions={
              <Link to={`/workflows?projectId=${p.id}`} className="text-xs font-medium text-accent hover:underline">
                Open in Workflows
              </Link>
            }
          >
            {workflows.isPending ? (
              <div className="p-4">
                <LoadingBlock label="Loading workflows" />
              </div>
            ) : workflows.isError ? (
              <ErrorState error={workflows.error} onRetry={() => void workflows.refetch()} />
            ) : workflows.data.items.length === 0 ? (
              <EmptyState icon={<Workflow size={20} />} title="No workflows in this project" description="Assign a workflow to this project from its settings." />
            ) : (
              <ul className="divide-y divide-border">
                {workflows.data.items.map((w) => (
                  <li key={w.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                    <Link to={`/workflows/${w.id}`} className="truncate text-[13px] font-medium hover:underline">
                      {w.name}
                    </Link>
                    <span className="whitespace-nowrap text-xs text-subtle">
                      {w.latestPublishedVersionNumber ? `v${w.latestPublishedVersionNumber}` : 'Unpublished'} · {formatRelative(w.updatedAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
        <Panel title="About">
          <KeyValue
            columns={1}
            items={[
              { label: 'Project ID', value: p.id, mono: true },
              { label: 'Created', value: formatDateTime(p.createdAt) },
              { label: 'Updated', value: formatDateTime(p.updatedAt) },
            ]}
          />
        </Panel>
      </div>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === 'archive' ? 'Archive project?' : 'Restore project?'}
        message={
          confirm === 'archive'
            ? 'The project is hidden from default lists. Its workflows and execution history are kept and you can restore it later.'
            : 'The project returns to the default project list.'
        }
        confirmLabel={confirm === 'archive' ? 'Archive project' : 'Restore project'}
        tone={confirm === 'archive' ? 'danger' : 'primary'}
        pending={archive.isPending}
        onConfirm={runArchive}
        onCancel={() => setConfirm(null)}
      />
    </>
  );
}
