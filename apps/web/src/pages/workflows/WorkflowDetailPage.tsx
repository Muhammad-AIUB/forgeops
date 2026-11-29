import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { Archive, Copy, Lock, Pencil, Play, Wrench } from 'lucide-react';
import type { WorkflowVersionDto } from '@forgeops/contracts';
import { useArchiveWorkflow, useExecutions, useWorkflow, useWorkflowVersions } from '../../api/queries';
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
import { DataTable, type Column } from '../../components/ui/Table';
import { TabPanel, Tabs } from '../../components/ui/Tabs';
import { useToast } from '../../components/ui/Toast';
import { DefinitionView } from '../../components/domain/DefinitionView';
import { ExecutionsTable } from '../../components/domain/ExecutionsTable';
import { DuplicateWorkflowDialog, EditWorkflowDialog, RunWorkflowDialog } from './WorkflowDialogs';

type Tab = 'overview' | 'versions' | 'executions';

export function WorkflowDetailPage() {
  const { workflowId = '' } = useParams();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const tab = (['overview', 'versions', 'executions'].includes(params.get('tab') ?? '') ? params.get('tab') : 'overview') as Tab;
  const workflow = useWorkflow(workflowId);
  const versions = useWorkflowVersions(workflowId, tab === 'versions');
  const executions = useExecutions({ page: 1, pageSize: 20, workflowId, sort: 'createdAt', order: 'desc' });
  const archive = useArchiveWorkflow(workflowId);
  const toast = useToast();
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<'run' | 'duplicate' | 'archive' | 'edit' | null>(null);
  const [runVersion, setRunVersion] = useState<string | null>(null);
  usePageMeta(workflow.data?.name ?? 'Workflow', [{ label: 'Workflows', to: '/workflows' }]);

  if (workflow.isPending) return <LoadingBlock label="Loading workflow" />;
  if (workflow.isError) {
    return (
      <div className="rounded-md border border-border bg-surface">
        <ErrorState error={workflow.error} onRetry={() => void workflow.refetch()} />
      </div>
    );
  }
  const w = workflow.data;
  const canEdit = can('workflow:edit') && !w.archived;
  const canRun = can('execution:start') && !w.archived;
  const runDisabledReason = !w.latestPublishedVersionId ? 'Publish a version before running this workflow' : null;

  const versionColumns: Column<WorkflowVersionDto>[] = [
    {
      key: 'version',
      header: 'Version',
      cell: (v) =>
        v.status === 'DRAFT' ? (
          <Badge tone="info">Draft</Badge>
        ) : (
          <Link to={`/workflows/${w.id}/versions/${v.id}`} className="inline-flex items-center gap-1.5 font-mono text-xs font-medium text-accent hover:underline">
            v{v.versionNumber}
            {v.id === w.latestPublishedVersionId ? <Badge tone="success">Latest</Badge> : null}
          </Link>
        ),
    },
    {
      key: 'status',
      header: 'State',
      cell: (v) =>
        v.status === 'PUBLISHED' ? (
          <span className="inline-flex items-center gap-1 text-xs text-muted">
            <Lock size={12} aria-hidden="true" /> Immutable
          </span>
        ) : (
          <span className="text-xs text-muted">Editable</span>
        ),
    },
    { key: 'steps', header: 'Steps', align: 'right', cell: (v) => <span className="tabular-nums">{v.definition.steps.length}</span> },
    { key: 'note', header: 'Change note', hideBelow: 'md', cell: (v) => <span className="text-muted">{v.changeNote ?? '—'}</span> },
    {
      key: 'when',
      header: 'Published',
      align: 'right',
      cell: (v) => <span className="whitespace-nowrap tabular-nums text-muted">{v.publishedAt ? formatDateTime(v.publishedAt) : `Saved ${formatRelative(v.createdAt)}`}</span>,
    },
    {
      key: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      cell: (v) =>
        v.status === 'PUBLISHED' && canRun ? (
          <Button
            size="sm"
            icon={<Play size={13} />}
            onClick={() => {
              setRunVersion(v.id);
              setDialog('run');
            }}
          >
            Run
          </Button>
        ) : v.status === 'DRAFT' && canEdit ? (
          <ButtonLink size="sm" to={`/workflows/${w.id}/builder`} icon={<Wrench size={13} />}>
            Open builder
          </ButtonLink>
        ) : null,
    },
  ];

  return (
    <>
      <PageHeader
        title={w.name}
        description={w.description || undefined}
        meta={
          <>
            {w.latestPublishedVersionNumber ? <Badge mono>v{w.latestPublishedVersionNumber}</Badge> : <Badge>Unpublished</Badge>}
            {w.hasDraft ? <Badge tone="info">Unpublished draft</Badge> : null}
            {w.archived ? <Badge>Archived</Badge> : null}
            {w.projectId ? (
              <Link to={`/projects/${w.projectId}`} className="hover:underline">
                {w.projectName ?? 'Project'}
              </Link>
            ) : null}
          </>
        }
        actions={
          <>
            {canRun ? (
              <Button
                variant="primary"
                icon={<Play size={14} />}
                disabled={!!runDisabledReason}
                disabledReason={runDisabledReason}
                onClick={() => {
                  setRunVersion(null);
                  setDialog('run');
                }}
              >
                Run
              </Button>
            ) : null}
            {canEdit ? (
              <ButtonLink to={`/workflows/${w.id}/builder`} icon={<Wrench size={14} />}>
                {w.hasDraft ? 'Edit draft' : 'Open builder'}
              </ButtonLink>
            ) : null}
            {can('workflow:edit') ? (
              <>
                {canEdit ? <Button icon={<Pencil size={14} />} onClick={() => setDialog('edit')}>Details</Button> : null}
                <Button icon={<Copy size={14} />} onClick={() => setDialog('duplicate')}>
                  Duplicate
                </Button>
                {!w.archived ? (
                  <Button variant="danger-ghost" icon={<Archive size={14} />} onClick={() => setDialog('archive')}>
                    Archive
                  </Button>
                ) : null}
              </>
            ) : null}
          </>
        }
      />
      <Tabs
        idPrefix="wf"
        label="Workflow sections"
        value={tab}
        onChange={(t) => setParams(t === 'overview' ? {} : { tab: t }, { replace: true })}
        tabs={[
          { id: 'overview', label: 'Overview' },
          { id: 'versions', label: 'Versions' },
          { id: 'executions', label: 'Executions', count: executions.data?.total },
        ]}
        className="mb-4"
      />
      {tab === 'overview' ? (
        <TabPanel idPrefix="wf" tabId="overview" className="grid gap-4 lg:grid-cols-3">
          <Panel
            title={w.latestPublished ? `Published definition · v${w.latestPublished.versionNumber}` : 'Definition'}
            description={w.latestPublished ? 'Published versions are immutable. Edit the draft to change future versions.' : undefined}
            className="lg:col-span-2"
            flush
          >
            {w.latestPublished ? (
              <DefinitionView definition={w.latestPublished.definition} />
            ) : (
              <EmptyState
                title="No published version"
                description={w.hasDraft ? 'A draft exists. Publish it from the builder to make it runnable.' : 'Open the builder to add steps.'}
                action={
                  canEdit ? (
                    <ButtonLink to={`/workflows/${w.id}/builder`} variant="primary" icon={<Wrench size={14} />}>
                      Open builder
                    </ButtonLink>
                  ) : null
                }
              />
            )}
          </Panel>
          <Panel title="About">
            <KeyValue
              columns={1}
              items={[
                { label: 'Workflow ID', value: w.id, mono: true },
                { label: 'Steps (latest)', value: w.stepCount },
                {
                  label: 'Draft',
                  value: w.draft ? `Saved ${formatRelative(w.draft.createdAt)} · ${w.draft.definition.steps.length} steps` : 'None',
                },
                { label: 'Created', value: formatDateTime(w.createdAt) },
                { label: 'Updated', value: formatDateTime(w.updatedAt) },
              ]}
            />
          </Panel>
        </TabPanel>
      ) : null}
      {tab === 'versions' ? (
        <TabPanel idPrefix="wf" tabId="versions">
          <Panel title="Version history" description="Version numbers are assigned by the server when a draft is published." flush>
            {versions.isError ? (
              <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
            ) : (
              <DataTable
                caption="Workflow versions"
                columns={versionColumns}
                rows={versions.data}
                rowKey={(v) => v.id}
                loading={versions.isPending}
                empty={<EmptyState title="No versions yet" description="Save a draft in the builder, then publish it." />}
              />
            )}
          </Panel>
        </TabPanel>
      ) : null}
      {tab === 'executions' ? (
        <TabPanel idPrefix="wf" tabId="executions">
          <Panel
            title="Recent executions"
            flush
            actions={
              <Link to={`/executions?workflowId=${w.id}`} className="text-xs font-medium text-accent hover:underline">
                View all
              </Link>
            }
          >
            {executions.isError ? (
              <ErrorState error={executions.error} onRetry={() => void executions.refetch()} />
            ) : (
              <ExecutionsTable
                rows={executions.data?.items}
                loading={executions.isPending}
                empty={<EmptyState title="No executions yet" description="Run a published version to see executions here." />}
              />
            )}
          </Panel>
        </TabPanel>
      ) : null}

      <RunWorkflowDialog open={dialog === 'run'} onClose={() => setDialog(null)} workflow={w} defaultVersionId={runVersion} />
      <DuplicateWorkflowDialog open={dialog === 'duplicate'} onClose={() => setDialog(null)} workflow={w} />
      <EditWorkflowDialog open={dialog === 'edit'} onClose={() => setDialog(null)} workflow={w} />
      <ConfirmDialog
        open={dialog === 'archive'}
        title="Archive workflow?"
        message="Archived workflows cannot be run or edited. Published versions and execution history are kept for audit."
        confirmLabel="Archive workflow"
        pending={archive.isPending}
        onCancel={() => setDialog(null)}
        onConfirm={() =>
          archive.mutate(undefined, {
            onSuccess: () => {
              toast.success('Workflow archived.');
              setDialog(null);
              navigate('/workflows');
            },
            onError: (e) => {
              toast.error(errorMessage(e));
              setDialog(null);
            },
          })
        }
      />
    </>
  );
}
