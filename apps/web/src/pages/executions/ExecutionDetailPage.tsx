import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ChevronDown, ChevronRight, CircleSlash, Hourglass, RefreshCw, RotateCcw } from 'lucide-react';
import {
  isTerminalExecutionStatus,
  type ExecutionDetailDto,
  type ExecutionLogDto,
  type ExecutionStatus,
  type ExecutionStepDto,
} from '@forgeops/contracts';
import { POLL, useCancelExecution, useExecution, useStartExecution } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { useAuth } from '../../auth/AuthProvider';
import { errorMessage, newIdempotencyKey } from '../../lib/api';
import { cn, durationBetween, formatDateTime, formatDuration, formatTime, shortId } from '../../lib/format';
import { useNow } from '../../lib/hooks';
import { Badge } from '../../components/ui/Badge';
import { Button, ButtonLink } from '../../components/ui/Button';
import { ConfirmDialog } from '../../components/ui/Dialog';
import { JsonViewer } from '../../components/ui/JsonViewer';
import { PageHeader } from '../../components/ui/PageHeader';
import { KeyValue, Panel } from '../../components/ui/Panel';
import { Callout, EmptyState, ErrorState, LoadingBlock } from '../../components/ui/States';
import { useToast } from '../../components/ui/Toast';
import { ExecutionStatusPill, STEP_STATUS_META, StepStatusPill, TONE_TEXT, ApprovalRequiredBadge } from '../../components/domain/status';
import { ExecutionProgress } from '../../components/domain/ExecutionsTable';
import { useExecutionLogs } from './useExecutionLogs';

const CANCELLABLE: readonly ExecutionStatus[] = ['QUEUED', 'RUNNING', 'WAITING_FOR_APPROVAL'];

function StepRow({ step, now, last }: { step: ExecutionStepDto; now: number; last: boolean }) {
  const [open, setOpen] = useState(false);
  const meta = STEP_STATUS_META[step.status] ?? STEP_STATUS_META.PENDING;
  const { Icon } = meta;
  const duration = durationBetween(step.startedAt, step.completedAt, now);
  const hasOutput = step.output !== null && step.output !== undefined;
  const outputId = `step-output-${step.stepId}`;
  return (
    <li className="relative flex gap-3 pb-4">
      {!last ? <span aria-hidden="true" className="absolute left-[11px] top-6 h-[calc(100%-1.25rem)] w-px bg-border" /> : null}
      <span className={cn('relative z-10 mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border bg-surface', TONE_TEXT[meta.tone])}>
        <Icon size={14} aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium">
            {step.index + 1}. {step.name}
          </span>
          <StepStatusPill status={step.status} />
          {step.approvalRequired ? <ApprovalRequiredBadge label="Approval gate" /> : null}
        </div>
        <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-subtle">
          <span className="font-mono">
            {step.activityType}@{step.activityVersion}
          </span>
          <span>Attempt {step.attempt}</span>
          <span className="tabular-nums">Duration {formatDuration(duration)}</span>
          {step.startedAt ? <span className="tabular-nums">Started {formatTime(step.startedAt)}</span> : null}
        </div>
        {step.failureReason ? (
          <p className="mt-1.5 rounded-sm border border-danger/30 bg-danger-soft px-2 py-1 text-xs text-danger">
            {step.failureCategory ? <span className="font-mono font-semibold">{step.failureCategory}: </span> : null}
            {step.failureReason}
          </p>
        ) : null}
        {hasOutput ? (
          <div className="mt-1.5">
            <button
              type="button"
              aria-expanded={open}
              aria-controls={outputId}
              onClick={() => setOpen((o) => !o)}
              className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
            >
              {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              {open ? 'Hide output' : 'Show output'}
            </button>
            {open ? (
              <div id={outputId} className="mt-1.5">
                <JsonViewer value={step.output} label={`Output of step ${step.name}`} maxHeight={280} />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}

const LEVEL_TONE = { info: 'neutral', warn: 'warning', error: 'danger' } as const;

function LogsPanel({ logs, loading, error, onRetry, active }: { logs: ExecutionLogDto[]; loading: boolean; error: unknown; onRetry: () => void; active: boolean }) {
  return (
    <Panel
      title="Logs"
      description={active ? `New entries are fetched every ${POLL.execution / 1000} s.` : 'Execution finished; logs are complete.'}
      flush
      actions={<Button size="sm" variant="ghost" icon={<RefreshCw size={13} />} onClick={onRetry} aria-label="Fetch new log entries">Refresh</Button>}
    >
      {error && logs.length === 0 ? (
        <ErrorState error={error} onRetry={onRetry} title="Could not load logs" />
      ) : loading && logs.length === 0 ? (
        <div className="p-4">
          <LoadingBlock label="Loading logs" />
        </div>
      ) : logs.length === 0 ? (
        <EmptyState title="No log entries yet" />
      ) : (
        <div className="max-h-[420px] overflow-auto">
          <table className="w-full border-collapse font-mono text-[12px]">
            <caption className="sr-only">Execution logs</caption>
            <thead className="sr-only">
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Level</th>
                <th scope="col">Step</th>
                <th scope="col">Message</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((l) => (
                <tr key={l.id} className="border-b border-border align-top last:border-0">
                  <td className="whitespace-nowrap px-3 py-1 tabular-nums text-subtle">{formatTime(l.createdAt)}</td>
                  <td className="px-1 py-1">
                    <Badge tone={LEVEL_TONE[l.level] ?? 'neutral'} mono>
                      {l.level}
                    </Badge>
                  </td>
                  <td className="whitespace-nowrap px-2 py-1 text-subtle">{l.stepId ?? '—'}</td>
                  <td className="w-full whitespace-pre-wrap break-all px-3 py-1 text-fg">{l.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {error ? (
            <p className="border-t border-border px-3 py-1.5 text-xs text-danger" role="alert">
              Fetching new entries failed: {errorMessage(error)}
            </p>
          ) : null}
        </div>
      )}
    </Panel>
  );
}

export function ExecutionDetailPage() {
  const { executionId = '' } = useParams();
  const execution = useExecution(executionId);
  usePageMeta(`Execution ${shortId(executionId)}`, [{ label: 'Executions', to: '/executions' }]);

  if (execution.isPending) return <LoadingBlock label="Loading execution" />;
  if (!execution.data) {
    return (
      <div className="rounded-md border border-border bg-surface">
        <ErrorState error={execution.error} onRetry={() => void execution.refetch()} retrying={execution.isFetching} />
      </div>
    );
  }
  return <ExecutionMonitor key={execution.data.id} e={execution.data} updatedAt={execution.dataUpdatedAt} fetching={execution.isFetching} refetchError={execution.isError ? execution.error : null} />;
}

function ExecutionMonitor({ e, updatedAt, fetching, refetchError }: { e: ExecutionDetailDto; updatedAt: number; fetching: boolean; refetchError: unknown }) {
  const { can } = useAuth();
  const terminal = isTerminalExecutionStatus(e.status);
  const now = useNow(terminal ? 60_000 : 1000);
  const logs = useExecutionLogs(e.id, !terminal);
  const cancel = useCancelExecution(e.id);
  const start = useStartExecution();
  const toast = useToast();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState<'cancel' | 'rerun' | null>(null);
  const [rerunKey, setRerunKey] = useState('');

  const steps = [...e.steps].sort((a, b) => a.index - b.index);
  const duration = e.durationMs ?? durationBetween(e.startedAt, e.completedAt, now);
  const canCancel = can('execution:cancel') && CANCELLABLE.includes(e.status);

  return (
    <>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {e.workflowName}
            <span className="font-mono text-sm font-normal text-subtle">v{e.versionNumber}</span>
            <ExecutionStatusPill status={e.status} />
          </span>
        }
        meta={
          <>
            <span className="font-mono">{e.id}</span>
            <span aria-hidden="true">·</span>
            <span aria-live="polite">
              {terminal ? 'Final state' : fetching ? 'Updating…' : `Last updated ${formatTime(updatedAt)}`}
              {terminal ? ` · last updated ${formatTime(updatedAt)}` : ` · refreshes every ${POLL.execution / 1000} s`}
            </span>
          </>
        }
        actions={
          <>
            {canCancel ? (
              <Button variant="danger-ghost" icon={<CircleSlash size={14} />} onClick={() => setConfirm('cancel')}>
                Cancel execution
              </Button>
            ) : null}
            {terminal && can('execution:start') ? (
              <Button
                icon={<RotateCcw size={14} />}
                onClick={() => {
                  setRerunKey(newIdempotencyKey());
                  start.reset();
                  setConfirm('rerun');
                }}
              >
                Run again
              </Button>
            ) : null}
            <ButtonLink to={`/workflows/${e.workflowId}/versions/${e.workflowVersionId}`}>View version</ButtonLink>
          </>
        }
      />

      {refetchError ? (
        <div className="mb-4">
          <Callout tone="danger" title="Live updates failed">
            {errorMessage(refetchError)} Showing the last known state from {formatTime(updatedAt)}.
          </Callout>
        </div>
      ) : null}

      {e.pendingApprovalId && e.status === 'WAITING_FOR_APPROVAL' ? (
        <div className="mb-4">
          <Callout
            tone="warning"
            icon={<Hourglass size={16} />}
            title="Waiting for approval"
            action={
              <ButtonLink to={`/approvals/${e.pendingApprovalId}`} variant="primary" size="sm">
                Review approval
              </ButtonLink>
            }
          >
            A step requires approval by an Owner who did not start this execution.
          </Callout>
        </div>
      ) : null}

      {e.status === 'CANCELLING' ? (
        <div className="mb-4">
          <Callout tone="neutral" icon={<CircleSlash size={16} />} title="Cancellation requested">
            {e.cancelRequestedAt ? `Requested ${formatDateTime(e.cancelRequestedAt)}. ` : null}The current step may still finish before the execution stops.
          </Callout>
        </div>
      ) : null}

      {e.failureReason && terminal ? (
        <div className="mb-4">
          <Callout tone="danger" title={e.failureCategory ? `Failure: ${e.failureCategory}` : 'Failure'}>
            {e.failureReason}
          </Callout>
        </div>
      ) : null}

      <div className="grid gap-4 xl:grid-cols-3">
        <div className="min-w-0 space-y-4 xl:col-span-2">
          <Panel title="Steps" description="Steps run sequentially in definition order." actions={<ExecutionProgress e={e} />}>
            {steps.length === 0 ? (
              <EmptyState title="No steps recorded yet" />
            ) : (
              <ol aria-label="Execution steps">
                {steps.map((s, i) => (
                  <StepRow key={s.stepId} step={s} now={now} last={i === steps.length - 1} />
                ))}
              </ol>
            )}
          </Panel>
          <LogsPanel logs={logs.logs} loading={logs.loading} error={logs.error} onRetry={() => void logs.refetch()} active={!terminal} />
        </div>
        <Panel title="Details">
          <KeyValue
            columns={1}
            items={[
              {
                label: 'Workflow',
                value: (
                  <Link to={`/workflows/${e.workflowId}`} className="text-accent hover:underline">
                    {e.workflowName}
                  </Link>
                ),
              },
              {
                label: 'Pinned version',
                value: (
                  <Link to={`/workflows/${e.workflowId}/versions/${e.workflowVersionId}`} className="font-mono text-xs text-accent hover:underline">
                    v{e.versionNumber} · {shortId(e.workflowVersionId)}
                  </Link>
                ),
              },
              { label: 'Triggered by', value: e.triggeredByName },
              { label: 'Created', value: formatDateTime(e.createdAt) },
              { label: 'Started', value: formatDateTime(e.startedAt) },
              { label: 'Completed', value: formatDateTime(e.completedAt) },
              { label: 'Duration', value: <span className="tabular-nums">{formatDuration(duration)}</span> },
              { label: 'Current step', value: e.currentStepId ?? '—', mono: true },
              ...(e.cancelRequestedAt ? [{ label: 'Cancel requested', value: formatDateTime(e.cancelRequestedAt) }] : []),
            ]}
          />
        </Panel>
      </div>

      <ConfirmDialog
        open={confirm === 'cancel'}
        title="Cancel this execution?"
        message="The execution moves to Cancelling and stops after the current step. Completed steps are not rolled back."
        confirmLabel="Cancel execution"
        cancelLabel="Keep running"
        pending={cancel.isPending}
        onCancel={() => setConfirm(null)}
        onConfirm={() =>
          cancel.mutate(undefined, {
            onSuccess: () => {
              toast.success('Cancellation requested.');
              setConfirm(null);
            },
            onError: (err) => {
              toast.error(errorMessage(err));
              setConfirm(null);
            },
          })
        }
      />
      <ConfirmDialog
        open={confirm === 'rerun'}
        tone="primary"
        title="Run again?"
        message={`Starts a new execution of ${e.workflowName} v${e.versionNumber}. This execution's history is unchanged.`}
        confirmLabel="Start new execution"
        pending={start.isPending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (start.isPending) return;
          start.mutate(
            { workflowId: e.workflowId, workflowVersionId: e.workflowVersionId, idempotencyKey: rerunKey },
            {
              onSuccess: (res) => {
                setConfirm(null);
                toast.success('New execution started.');
                navigate(`/executions/${res.executionId}`);
              },
              onError: (err) => toast.error(errorMessage(err)),
            },
          );
        }}
      />
    </>
  );
}
