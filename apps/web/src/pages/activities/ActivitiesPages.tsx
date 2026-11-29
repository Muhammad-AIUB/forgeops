import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { Boxes } from 'lucide-react';
import type { ActivityDto } from '@forgeops/contracts';
import { useActivities, useActivity } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { Badge } from '../../components/ui/Badge';
import { SearchInput } from '../../components/ui/Form';
import { JsonViewer } from '../../components/ui/JsonViewer';
import { PageHeader } from '../../components/ui/PageHeader';
import { KeyValue, Panel } from '../../components/ui/Panel';
import { Callout, EmptyState, ErrorState, LoadingBlock } from '../../components/ui/States';
import { DataTable, type Column } from '../../components/ui/Table';
import { ApprovalRequiredBadge, RiskBadge, SimulatedBadge, UnavailableBadge } from '../../components/domain/status';

function ActivityBadges({ a }: { a: ActivityDto }) {
  return (
    <div className="flex flex-wrap gap-1">
      <RiskBadge risk={a.risk} />
      {a.approvalRequired ? <ApprovalRequiredBadge /> : null}
      {a.simulated ? <SimulatedBadge /> : null}
      {a.availability.status !== 'available' ? <UnavailableBadge reason={a.availability.reason} /> : null}
    </div>
  );
}

export function ActivitiesPage() {
  usePageMeta('Activity Registry');
  const catalog = useActivities();
  const [q, setQ] = useState('');
  const items = useMemo(() => {
    const term = q.trim().toLowerCase();
    const all = catalog.data?.items;
    if (!all || !term) return all;
    return all.filter((a) => `${a.displayName} ${a.type} ${a.category} ${a.description}`.toLowerCase().includes(term));
  }, [catalog.data, q]);

  const columns: Column<ActivityDto>[] = [
    {
      key: 'name',
      header: 'Activity',
      cell: (a) => (
        <div className="min-w-0">
          <Link to={`/activities/${encodeURIComponent(a.type)}`} className="font-medium text-fg hover:underline">
            {a.displayName}
          </Link>
          <div className="font-mono text-[11px] text-subtle">
            {a.type}@{a.version}
          </div>
        </div>
      ),
    },
    { key: 'category', header: 'Category', hideBelow: 'md', cell: (a) => <Badge mono>{a.category}</Badge> },
    { key: 'badges', header: 'Properties', cell: (a) => <ActivityBadges a={a} /> },
    { key: 'timeout', header: 'Timeout', align: 'right', hideBelow: 'sm', cell: (a) => <span className="tabular-nums text-muted">{a.timeoutSeconds}s</span> },
    {
      key: 'retries',
      header: 'Max attempts',
      align: 'right',
      hideBelow: 'lg',
      cell: (a) => <span className="tabular-nums text-muted">{a.retry.maximumAttempts}</span>,
    },
  ];

  return (
    <>
      <PageHeader
        title="Activity Registry"
        description="The allowlist of credential-free activities workflows can use. Workers never run arbitrary commands."
        meta={catalog.data ? <span className="font-mono">Registry {catalog.data.registryVersion}</span> : null}
      />
      <div className="rounded-md border border-border bg-surface">
        <div className="border-b border-border px-3 py-2.5">
          <SearchInput aria-label="Filter activities" placeholder="Filter activities" className="w-full sm:w-72" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {catalog.isError ? (
          <ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />
        ) : (
          <DataTable
            caption="Registered activities"
            columns={columns}
            rows={items}
            rowKey={(a) => `${a.type}@${a.version}`}
            loading={catalog.isPending}
            empty={<EmptyState icon={<Boxes size={22} />} title={q ? 'No activities match' : 'The registry is empty'} />}
          />
        )}
      </div>
    </>
  );
}

export function ActivityDetailPage() {
  const { activityType = '' } = useParams();
  const activity = useActivity(activityType);
  usePageMeta(activity.data?.displayName ?? activityType, [{ label: 'Activity Registry', to: '/activities' }]);
  if (activity.isPending) return <LoadingBlock label="Loading activity" />;
  if (activity.isError) {
    return (
      <div className="rounded-md border border-border bg-surface">
        <ErrorState error={activity.error} onRetry={() => void activity.refetch()} />
      </div>
    );
  }
  const a = activity.data;
  return (
    <>
      <PageHeader title={a.displayName} description={a.description} meta={<span className="font-mono">{a.type}@{a.version}</span>} />
      <div className="mb-4 space-y-3">
        <ActivityBadges a={a} />
        {a.availability.status !== 'available' ? (
          <Callout tone="neutral" title="Unavailable">
            {a.availability.reason ?? 'No reason given.'} Workflows that use this activity cannot be published.
          </Callout>
        ) : null}
        {a.simulated ? (
          <Callout tone="info" title="Simulation only">
            This activity records a simulated result and contacts no external system.
          </Callout>
        ) : null}
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="min-w-0 space-y-4 lg:col-span-2">
          <Panel title="Input fields" flush>
            {a.inputFields.length === 0 ? (
              <EmptyState title="No inputs" />
            ) : (
              <DataTable
                caption="Input fields"
                rows={a.inputFields}
                rowKey={(f) => f.name}
                columns={[
                  {
                    key: 'name',
                    header: 'Field',
                    cell: (f) => (
                      <div>
                        <span className="font-medium">{f.label}</span>
                        <div className="font-mono text-[11px] text-subtle">{f.name}</div>
                      </div>
                    ),
                  },
                  { key: 'type', header: 'Type', cell: (f) => <Badge mono>{f.type}</Badge> },
                  { key: 'req', header: 'Required', cell: (f) => (f.required ? 'Yes' : 'No') },
                  {
                    key: 'constraints',
                    header: 'Constraints',
                    cell: (f) => (
                      <span className="text-xs text-muted">
                        {[
                          f.min !== undefined ? `min ${f.min}` : null,
                          f.max !== undefined ? `max ${f.max}` : null,
                          f.maxLength !== undefined ? `≤ ${f.maxLength} chars` : null,
                          f.options ? `one of ${f.options.join(', ')}` : null,
                          f.defaultValue !== undefined ? `default ${String(f.defaultValue)}` : null,
                        ]
                          .filter(Boolean)
                          .join(' · ') || '—'}
                      </span>
                    ),
                  },
                ]}
              />
            )}
          </Panel>
          <Panel title="Input JSON schema">
            <JsonViewer value={a.inputJsonSchema} label="Input JSON schema" />
          </Panel>
          <Panel title="Result JSON schema">
            <JsonViewer value={a.resultJsonSchema} label="Result JSON schema" />
          </Panel>
        </div>
        <Panel title="Execution policy">
          <KeyValue
            columns={1}
            items={[
              { label: 'Category', value: a.category },
              { label: 'Risk', value: <RiskBadge risk={a.risk} /> },
              { label: 'Approval', value: a.approvalRequired ? 'Always required (Registry minimum)' : 'Optional per step' },
              { label: 'Timeout', value: `${a.timeoutSeconds} s` },
              { label: 'Maximum attempts', value: a.retry.maximumAttempts },
              { label: 'Initial retry interval', value: `${a.retry.initialIntervalSeconds} s` },
              { label: 'Backoff coefficient', value: `×${a.retry.backoffCoefficient}` },
              { label: 'Maximum retry interval', value: `${a.retry.maximumIntervalSeconds} s` },
              { label: 'Availability', value: a.availability.status === 'available' ? 'Available' : `Unavailable — ${a.availability.reason ?? 'no reason given'}` },
            ]}
          />
        </Panel>
      </div>
    </>
  );
}
