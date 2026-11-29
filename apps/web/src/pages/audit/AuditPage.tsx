import { useState } from 'react';
import { ChevronDown, ChevronRight, ScrollText } from 'lucide-react';
import type { AuditEventDto } from '@forgeops/contracts';
import { useAuditEvents, useMembers } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { dateInputToIso, formatDateTime } from '../../lib/format';
import { toPage, useUrlState } from '../../lib/hooks';
import { Badge, type Tone } from '../../components/ui/Badge';
import { ButtonLink, IconButton } from '../../components/ui/Button';
import { Field, Input, Select } from '../../components/ui/Form';
import { JsonViewer } from '../../components/ui/JsonViewer';
import { PageHeader } from '../../components/ui/PageHeader';
import { Pagination } from '../../components/ui/Pagination';
import { EmptyState, ErrorState } from '../../components/ui/States';
import { DataTable, type Column } from '../../components/ui/Table';
import { DebouncedSearch } from '../../components/domain/DebouncedSearch';

const PAGE_SIZE = 50;
const SEVERITY_TONE: Record<AuditEventDto['severity'], Tone> = { info: 'neutral', warning: 'warning', security: 'danger' };
const OUTCOME_TONE: Record<AuditEventDto['outcome'], Tone> = { success: 'success', failure: 'danger', denied: 'warning' };

export function AuditPage() {
  usePageMeta('Audit Logs');
  const [state, set] = useUrlState({ actorId: '', action: '', targetType: '', severity: '', from: '', to: '', page: '1' });
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const page = toPage(state.page);
  const members = useMembers({ page: 1, pageSize: 100 });
  const severity = state.severity === 'info' || state.severity === 'warning' || state.severity === 'security' ? state.severity : undefined;
  const query = useAuditEvents({
    page,
    pageSize: PAGE_SIZE,
    actorId: state.actorId || undefined,
    action: state.action || undefined,
    targetType: state.targetType || undefined,
    severity,
    from: dateInputToIso(state.from, 'start'),
    to: dateInputToIso(state.to, 'end'),
  });
  const filtered = Object.entries(state).some(([k, v]) => k !== 'page' && v);

  function toggle(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const columns: Column<AuditEventDto>[] = [
    {
      key: 'expand',
      header: <span className="sr-only">Details</span>,
      className: 'w-8',
      cell: (e) => (
        <IconButton
          size="sm"
          label={expanded.has(e.id) ? 'Hide metadata' : 'Show metadata'}
          aria-expanded={expanded.has(e.id)}
          icon={expanded.has(e.id) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          onClick={() => toggle(e.id)}
          showTooltip={false}
        />
      ),
    },
    { key: 'time', header: 'Time', cell: (e) => <span className="whitespace-nowrap tabular-nums text-muted">{formatDateTime(e.occurredAt)}</span> },
    { key: 'actor', header: 'Actor', cell: (e) => <span>{e.actorName ?? <span className="text-subtle">System</span>}</span> },
    { key: 'action', header: 'Action', cell: (e) => <span className="font-mono text-xs">{e.action}</span> },
    {
      key: 'target',
      header: 'Target',
      hideBelow: 'md',
      cell: (e) => (
        <span className="font-mono text-xs text-muted">
          {e.targetType}
          {e.targetId ? `:${e.targetId.slice(0, 8)}` : ''}
        </span>
      ),
    },
    { key: 'outcome', header: 'Outcome', cell: (e) => <Badge tone={OUTCOME_TONE[e.outcome]}>{e.outcome}</Badge> },
    { key: 'severity', header: 'Severity', hideBelow: 'sm', cell: (e) => <Badge tone={SEVERITY_TONE[e.severity]}>{e.severity}</Badge> },
  ];

  return (
    <>
      <PageHeader title="Audit Logs" description="Append-only record of security-relevant and state-changing actions." />
      <div className="rounded-md border border-border bg-surface">
        <div className="grid gap-3 border-b border-border px-3 py-3 sm:grid-cols-2 lg:grid-cols-6">
          <Field label="Actor">
            {(p) => (
              <Select {...p} value={state.actorId} onChange={(e) => set({ actorId: e.target.value })}>
                <option value="">Anyone</option>
                {members.data?.items.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <div className="flex flex-col gap-1">
            <span className="text-[13px] font-medium">Action</span>
            <DebouncedSearch value={state.action} onChange={(action) => set({ action })} label="Filter by action" placeholder="e.g. workflow.publish" />
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-[13px] font-medium">Target type</span>
            <DebouncedSearch value={state.targetType} onChange={(targetType) => set({ targetType })} label="Filter by target type" placeholder="e.g. workflow" />
          </div>
          <Field label="Severity">
            {(p) => (
              <Select {...p} value={state.severity} onChange={(e) => set({ severity: e.target.value })}>
                <option value="">Any</option>
                <option value="info">Info</option>
                <option value="warning">Warning</option>
                <option value="security">Security</option>
              </Select>
            )}
          </Field>
          <Field label="From">
            {(p) => <Input {...p} type="date" value={state.from} onChange={(e) => set({ from: e.target.value })} />}
          </Field>
          <Field label="To">
            {(p) => <Input {...p} type="date" value={state.to} onChange={(e) => set({ to: e.target.value })} />}
          </Field>
        </div>
        {query.isError ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />
        ) : (
          <>
            <DataTable
              caption="Audit events"
              columns={columns}
              rows={query.data?.items}
              rowKey={(e) => e.id}
              loading={query.isPending}
              renderExpanded={(e) =>
                expanded.has(e.id) ? (
                  <div className="grid gap-3 lg:grid-cols-[1fr_2fr]">
                    <dl className="space-y-1 text-xs">
                      <div>
                        <dt className="eyebrow">Event ID</dt>
                        <dd className="font-mono">{e.id}</dd>
                      </div>
                      <div>
                        <dt className="eyebrow">Target</dt>
                        <dd className="font-mono break-all">
                          {e.targetType} {e.targetId ?? ''}
                        </dd>
                      </div>
                      <div>
                        <dt className="eyebrow">Request ID</dt>
                        <dd className="font-mono">{e.requestId ?? '—'}</dd>
                      </div>
                    </dl>
                    <JsonViewer value={e.metadata} label="Event metadata" maxHeight={240} />
                  </div>
                ) : null
              }
              empty={
                <EmptyState
                  icon={<ScrollText size={22} />}
                  title={filtered ? 'No events match these filters' : 'No audit events yet'}
                  action={filtered ? <ButtonLink to="/audit">Clear filters</ButtonLink> : null}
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
