import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { CircleX, Play, Plus, ShieldCheck, Workflow } from 'lucide-react';
import { useApprovals, useDashboard } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { useAuth } from '../../auth/AuthProvider';
import { cn, formatNumber, formatRelative, formatTime, shortId } from '../../lib/format';
import { ButtonLink } from '../../components/ui/Button';
import { PageHeader } from '../../components/ui/PageHeader';
import { Panel } from '../../components/ui/Panel';
import { EmptyState, ErrorState, LoadingBlock, Skeleton } from '../../components/ui/States';
import { ExecutionsTable } from '../../components/domain/ExecutionsTable';
import { TrendChart } from '../../components/domain/TrendChart';
import { ExecutionStatusPill, HealthPill, RiskBadge, SimulatedBadge } from '../../components/domain/status';

function Kpi({ label, value, hint, to, tone }: { label: string; value: number; hint?: ReactNode; to?: string; tone?: 'danger' | 'warning' }) {
  const body = (
    <>
      <p className="eyebrow">{label}</p>
      <p className={cn('mt-1 text-2xl font-semibold tabular-nums tracking-tight', tone === 'danger' && value > 0 && 'text-danger', tone === 'warning' && value > 0 && 'text-warning')}>
        {formatNumber(value)}
      </p>
      {hint ? <p className="mt-0.5 text-xs text-subtle">{hint}</p> : null}
    </>
  );
  const cls = 'block rounded-md border border-border bg-surface px-4 py-3';
  return to ? (
    <Link to={to} className={cn(cls, 'hover:border-border-strong')}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}

function DashboardSkeleton() {
  return (
    <LoadingBlock label="Loading overview">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="rounded-md border border-border bg-surface px-4 py-3">
            <Skeleton className="h-2.5 w-20" />
            <Skeleton className="mt-3 h-6 w-12" />
          </div>
        ))}
      </div>
      <div className="mt-4 rounded-md border border-border bg-surface p-4">
        <Skeleton className="h-40 w-full" />
      </div>
    </LoadingBlock>
  );
}

export function DashboardPage() {
  usePageMeta('Overview');
  const { can } = useAuth();
  const summary = useDashboard();
  const pending = useApprovals({ page: 1, pageSize: 5, status: 'PENDING' }, can('execution:read'));

  const header = (
    <PageHeader
      title="Overview"
      description="Workflow activity, failures and approvals across this workspace."
      meta={
        summary.data ? (
          <>
            <Link to="/settings?tab=system" className="inline-flex items-center gap-1.5 hover:underline">
              System <HealthPill status={summary.data.health} />
            </Link>
            <span aria-hidden="true">·</span>
            <span>Generated {formatTime(summary.data.generatedAt)}</span>
          </>
        ) : null
      }
      actions={
        <>
          {can('workflow:create') ? (
            <ButtonLink to="/workflows?new=1" variant="primary" icon={<Plus size={14} />}>
              New workflow
            </ButtonLink>
          ) : null}
          <ButtonLink to="/executions" icon={<Play size={14} />}>
            Executions
          </ButtonLink>
          <ButtonLink to="/approvals" icon={<ShieldCheck size={14} />}>
            Approvals
          </ButtonLink>
        </>
      }
    />
  );

  if (summary.isPending) {
    return (
      <>
        {header}
        <DashboardSkeleton />
      </>
    );
  }
  if (summary.isError) {
    return (
      <>
        {header}
        <div className="rounded-md border border-border bg-surface">
          <ErrorState error={summary.error} title="Could not load the overview" onRetry={() => void summary.refetch()} retrying={summary.isFetching} />
        </div>
      </>
    );
  }

  const d = summary.data;
  if (d.workflows.total === 0 && d.executions.total === 0) {
    return (
      <>
        {header}
        <div className="rounded-md border border-border bg-surface">
          <EmptyState
            icon={<Workflow size={24} />}
            title="No workflows yet"
            description="Workflows are versioned sequences of allowlisted activities. Create one, publish a version and run it to see activity here."
            action={
              can('workflow:create') ? (
                <ButtonLink to="/workflows?new=1" variant="primary" icon={<Plus size={14} />}>
                  Create your first workflow
                </ButtonLink>
              ) : (
                <p className="text-xs text-subtle">Ask a workspace Owner to create a workflow.</p>
              )
            }
          />
        </div>
      </>
    );
  }

  return (
    <>
      {header}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Active workflows" value={d.workflows.active} hint={`${formatNumber(d.workflows.archived)} archived`} to="/workflows" />
        <Kpi label="Executions" value={d.executions.total} to="/executions" />
        <Kpi label="Running" value={d.executions.running} to="/executions?status=RUNNING" />
        <Kpi label="Succeeded" value={d.executions.succeeded} to="/executions?status=COMPLETED" />
        <Kpi label="Failed" value={d.executions.failed} tone="danger" to="/executions?status=FAILED" />
        <Kpi label="Pending approvals" value={d.pendingApprovals} tone="warning" to="/approvals" />
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <Panel title="Execution trend" description="Last 14 days" className="xl:col-span-2">
          {d.trend.length === 0 ? <EmptyState title="No trend data" description="No executions were recorded in the last 14 days." /> : <TrendChart data={d.trend} />}
        </Panel>
        <Panel
          title="Pending approvals"
          actions={
            <Link to="/approvals" className="text-xs font-medium text-accent hover:underline">
              View all
            </Link>
          }
          flush
        >
          {pending.isPending ? (
            <div className="p-4">
              <LoadingBlock label="Loading approvals" />
            </div>
          ) : pending.isError ? (
            <ErrorState error={pending.error} onRetry={() => void pending.refetch()} />
          ) : pending.data.items.length === 0 ? (
            <EmptyState icon={<ShieldCheck size={20} />} title="Nothing waiting for approval" />
          ) : (
            <ul className="divide-y divide-border">
              {pending.data.items.map((a) => (
                <li key={a.id}>
                  <Link to={`/approvals/${a.id}`} className="block px-4 py-2.5 hover:bg-surface-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium">{a.stepName}</span>
                      <RiskBadge risk={a.risk} />
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 text-xs text-subtle">
                      <span className="truncate">
                        {a.workflowName} v{a.versionNumber}
                      </span>
                      {a.simulated ? <SimulatedBadge /> : null}
                      <span className="ml-auto whitespace-nowrap">{formatRelative(a.requestedAt)}</span>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <Panel
          title="Recent executions"
          className="xl:col-span-2"
          flush
          actions={
            <Link to="/executions" className="text-xs font-medium text-accent hover:underline">
              View all
            </Link>
          }
        >
          <ExecutionsTable
            rows={d.recentExecutions}
            compact
            caption="Recent executions"
            empty={<EmptyState title="No executions yet" description="Run a published workflow version to see it here." />}
          />
        </Panel>
        <Panel title="Recent failures" flush>
          {d.recentFailures.length === 0 ? (
            <EmptyState icon={<CircleX size={20} />} title="No recent failures" />
          ) : (
            <ul className="divide-y divide-border">
              {d.recentFailures.map((e) => (
                <li key={e.id}>
                  <Link to={`/executions/${e.id}`} className="block px-4 py-2.5 hover:bg-surface-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium">{e.workflowName}</span>
                      <ExecutionStatusPill status={e.status} />
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-xs text-muted">{e.failureReason ?? 'No failure reason recorded.'}</p>
                    <p className="mt-0.5 text-[11px] text-subtle">
                      <span className="font-mono">{shortId(e.id)}</span> · {formatRelative(e.completedAt ?? e.createdAt)}
                    </p>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </>
  );
}
