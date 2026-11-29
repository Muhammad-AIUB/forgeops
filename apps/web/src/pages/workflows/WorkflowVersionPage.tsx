import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { Lock, Play } from 'lucide-react';
import { useWorkflow, useWorkflowVersion } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { useAuth } from '../../auth/AuthProvider';
import { formatDateTime } from '../../lib/format';
import { Badge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import { JsonViewer } from '../../components/ui/JsonViewer';
import { PageHeader } from '../../components/ui/PageHeader';
import { KeyValue, Panel } from '../../components/ui/Panel';
import { ErrorState, LoadingBlock } from '../../components/ui/States';
import { DefinitionView } from '../../components/domain/DefinitionView';
import { RunWorkflowDialog } from './WorkflowDialogs';

export function WorkflowVersionPage() {
  const { workflowId = '', versionId = '' } = useParams();
  const { can } = useAuth();
  const workflow = useWorkflow(workflowId);
  const version = useWorkflowVersion(workflowId, versionId);
  const [runOpen, setRunOpen] = useState(false);
  const label = version.data ? (version.data.versionNumber ? `v${version.data.versionNumber}` : 'Draft') : 'Version';
  usePageMeta(label, [
    { label: 'Workflows', to: '/workflows' },
    { label: workflow.data?.name ?? 'Workflow', to: `/workflows/${workflowId}?tab=versions` },
  ]);

  if (version.isPending) return <LoadingBlock label="Loading version" />;
  if (version.isError) {
    return (
      <div className="rounded-md border border-border bg-surface">
        <ErrorState error={version.error} onRetry={() => void version.refetch()} />
      </div>
    );
  }
  const v = version.data;
  const published = v.status === 'PUBLISHED';

  return (
    <>
      <PageHeader
        title={`${workflow.data?.name ?? 'Workflow'} · ${label}`}
        meta={
          published ? (
            <Badge icon={<Lock size={11} aria-hidden="true" />}>Published · immutable</Badge>
          ) : (
            <Badge tone="info">Draft</Badge>
          )
        }
        actions={
          published && can('execution:start') && workflow.data && !workflow.data.archived ? (
            <Button variant="primary" icon={<Play size={14} />} onClick={() => setRunOpen(true)}>
              Run this version
            </Button>
          ) : null
        }
      />
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <Panel title="Steps" flush>
            <DefinitionView definition={v.definition} />
          </Panel>
          <Panel title="Definition JSON">
            <JsonViewer value={v.definition} label="Workflow definition JSON" />
          </Panel>
        </div>
        <Panel title="Version">
          <KeyValue
            columns={1}
            items={[
              { label: 'Version ID', value: v.id, mono: true },
              { label: 'Registry version', value: v.registryVersion ?? '—', mono: true },
              { label: 'Published', value: formatDateTime(v.publishedAt) },
              { label: 'Change note', value: v.changeNote ?? '—' },
              { label: 'Created', value: formatDateTime(v.createdAt) },
              {
                label: 'Executions',
                value: (
                  <Link to={`/executions?workflowId=${workflowId}`} className="text-accent hover:underline">
                    View executions of this workflow
                  </Link>
                ),
              },
            ]}
          />
        </Panel>
      </div>
      {workflow.data ? <RunWorkflowDialog open={runOpen} onClose={() => setRunOpen(false)} workflow={workflow.data} defaultVersionId={v.id} /> : null}
    </>
  );
}
