import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { ExecutionSummaryDto } from '@forgeops/contracts';
import { formatDateTime, formatDuration, formatRelative, shortId } from '../../lib/format';
import { DataTable, type Column, type SortState } from '../ui/Table';
import { ExecutionStatusPill } from './status';

export function ExecutionProgress({ e }: { e: ExecutionSummaryDto }) {
  const pct = e.stepCount > 0 ? Math.round((e.completedStepCount / e.stepCount) * 100) : 0;
  return (
    <div className="flex items-center gap-2">
      <div
        className="h-1.5 w-16 overflow-hidden rounded-full bg-surface-3"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={e.stepCount}
        aria-valuenow={e.completedStepCount}
        aria-label="Steps completed"
      >
        <div className="h-full bg-accent" style={{ width: `${pct}%` }} />
      </div>
      <span className="text-xs tabular-nums text-muted">
        {e.completedStepCount}/{e.stepCount}
      </span>
    </div>
  );
}

export function ExecutionsTable({
  rows,
  loading,
  empty,
  compact,
  sort,
  onSortChange,
  caption = 'Executions',
}: {
  rows: ExecutionSummaryDto[] | undefined;
  loading?: boolean;
  empty?: ReactNode;
  compact?: boolean;
  sort?: SortState;
  onSortChange?: (s: SortState) => void;
  caption?: string;
}) {
  const columns: Column<ExecutionSummaryDto>[] = [
    {
      key: 'id',
      header: 'Execution',
      cell: (e) => (
        <Link to={`/executions/${e.id}`} className="font-mono text-xs font-medium text-accent hover:underline">
          {shortId(e.id)}
        </Link>
      ),
    },
    {
      key: 'workflow',
      header: 'Workflow',
      cell: (e) => (
        <div className="min-w-0">
          <Link to={`/workflows/${e.workflowId}`} className="block truncate font-medium text-fg hover:underline">
            {e.workflowName}
          </Link>
          <span className="font-mono text-[11px] text-subtle">v{e.versionNumber}</span>
        </div>
      ),
    },
    { key: 'status', header: 'Status', cell: (e) => <ExecutionStatusPill status={e.status} /> },
    { key: 'progress', header: 'Steps', cell: (e) => <ExecutionProgress e={e} />, hideBelow: 'md' },
    ...(compact
      ? []
      : ([
          { key: 'triggeredBy', header: 'Triggered by', cell: (e) => <span className="text-muted">{e.triggeredByName}</span>, hideBelow: 'lg' },
          {
            key: 'duration',
            header: 'Duration',
            align: 'right',
            cell: (e) => <span className="tabular-nums text-muted">{formatDuration(e.durationMs)}</span>,
            hideBelow: 'md',
          },
        ] satisfies Column<ExecutionSummaryDto>[])),
    {
      key: 'createdAt',
      header: 'Started',
      sortKey: 'createdAt',
      align: 'right',
      cell: (e) => (
        <time dateTime={e.createdAt} title={formatDateTime(e.createdAt)} className="whitespace-nowrap tabular-nums text-muted">
          {formatRelative(e.createdAt)}
        </time>
      ),
    },
  ];
  return (
    <DataTable
      caption={caption}
      columns={columns}
      rows={rows}
      rowKey={(e) => e.id}
      loading={loading}
      empty={empty}
      sort={sort}
      onSortChange={onSortChange}
    />
  );
}
