import { useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { CircleCheck, CircleX, FlaskConical, Lock, TimerOff } from 'lucide-react';
import { approveRequestSchema, rejectRequestSchema, type ApprovalDto } from '@forgeops/contracts';
import { useDecideApproval, useApproval } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { errorMessage } from '../../lib/api';
import { formatCountdown, formatDateTime, shortId } from '../../lib/format';
import { useNow } from '../../lib/hooks';
import { Button } from '../../components/ui/Button';
import { Field, Textarea } from '../../components/ui/Form';
import { JsonViewer } from '../../components/ui/JsonViewer';
import { PageHeader } from '../../components/ui/PageHeader';
import { KeyValue, Panel } from '../../components/ui/Panel';
import { Callout, ErrorState, InlineError, LoadingBlock } from '../../components/ui/States';
import { useToast } from '../../components/ui/Toast';
import { ApprovalStatusPill, RiskBadge, SimulatedBadge } from '../../components/domain/status';

export function ApprovalDetailPage() {
  const { approvalId = '' } = useParams();
  const approval = useApproval(approvalId);
  usePageMeta(approval.data ? `Approval · ${approval.data.stepName}` : 'Approval', [{ label: 'Approvals', to: '/approvals' }]);
  if (approval.isPending) return <LoadingBlock label="Loading approval" />;
  if (approval.isError) {
    return (
      <div className="rounded-md border border-border bg-surface">
        <ErrorState error={approval.error} onRetry={() => void approval.refetch()} />
      </div>
    );
  }
  return <ApprovalView a={approval.data} />;
}

function ExpiryCountdown({ expiresAt }: { expiresAt: string }) {
  const now = useNow(1000);
  const left = formatCountdown(expiresAt, now);
  return (
    <span className="tabular-nums" aria-live="off">
      {left ? `Expires in ${left}` : 'Expiry time has passed'}
      <span className="block text-xs text-subtle">{formatDateTime(expiresAt)}</span>
    </span>
  );
}

function DecisionPanel({ a }: { a: ApprovalDto }) {
  const decide = useDecideApproval(a.id);
  const toast = useToast();
  const [comment, setComment] = useState('');
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [mode, setMode] = useState<'approve' | 'reject'>('approve');
  // Guards a second click in the same tick, before React re-renders with isPending.
  const submitting = useRef(false);

  const disabled = !a.canDecide || decide.isPending;
  const disabledReason = !a.canDecide ? (a.cannotDecideReason ?? 'You cannot decide this approval.') : null;

  function submit(kind: 'approve' | 'reject') {
    if (submitting.current || decide.isPending || !a.canDecide) return;
    if (kind === 'reject') {
      const parsed = rejectRequestSchema.safeParse({ reason });
      if (!parsed.success) {
        setReasonError(parsed.error.issues[0]?.message ?? 'A rejection reason is required');
        return;
      }
      setReasonError(null);
      submitting.current = true;
      decide.mutate(
        { kind: 'reject', reason: parsed.data.reason },
        {
          onSuccess: () => toast.success('Approval rejected. The execution will fail at this step.'),
          onSettled: () => {
            submitting.current = false;
          },
        },
      );
    } else {
      const parsed = approveRequestSchema.safeParse(comment.trim() ? { comment } : {});
      if (!parsed.success) return;
      submitting.current = true;
      decide.mutate(
        { kind: 'approve', comment: parsed.data.comment },
        {
          onSuccess: () => toast.success('Approved. The execution continues.'),
          onSettled: () => {
            submitting.current = false;
          },
        },
      );
    }
  }

  if (a.status !== 'PENDING') {
    return (
      <Panel title="Decision">
        <KeyValue
          columns={1}
          items={[
            { label: 'Outcome', value: <ApprovalStatusPill status={a.status} /> },
            { label: 'Decided by', value: a.decidedByName ?? '—' },
            { label: 'Decided at', value: formatDateTime(a.decidedAt) },
            { label: a.status === 'REJECTED' ? 'Reason' : 'Comment', value: a.reason ?? '—' },
          ]}
        />
      </Panel>
    );
  }

  return (
    <Panel title="Your decision">
      <div className="space-y-4">
        {!a.canDecide ? (
          <Callout tone="neutral" icon={<Lock size={15} />} title="You cannot decide this approval">
            {disabledReason}
          </Callout>
        ) : null}
        {decide.isError ? <InlineError>{errorMessage(decide.error)}</InlineError> : null}
        <div role="radiogroup" aria-label="Decision" className="grid grid-cols-2 gap-1 rounded-md border border-border bg-surface-2 p-0.5">
          {(['approve', 'reject'] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={mode === m}
              disabled={!a.canDecide}
              onClick={() => setMode(m)}
              className={`h-7 rounded-sm text-[13px] font-medium disabled:opacity-50 ${mode === m ? 'bg-surface text-fg shadow-sm' : 'text-muted'}`}
            >
              {m === 'approve' ? 'Approve' : 'Reject'}
            </button>
          ))}
        </div>
        {mode === 'approve' ? (
          <>
            <Field label="Comment" hint="Optional. Recorded in the audit log.">
              {(p) => <Textarea {...p} value={comment} maxLength={1000} disabled={!a.canDecide} onChange={(e) => setComment(e.target.value)} />}
            </Field>
            <Button
              variant="primary"
              className="w-full"
              icon={<CircleCheck size={14} />}
              disabled={disabled}
              disabledReason={disabledReason}
              loading={decide.isPending}
              onClick={() => submit('approve')}
            >
              Approve step
            </Button>
          </>
        ) : (
          <>
            <Field label="Rejection reason" required error={reasonError} hint="Required. Explain why this step must not run.">
              {(p) => (
                <Textarea
                  {...p}
                  value={reason}
                  maxLength={1000}
                  disabled={!a.canDecide}
                  onChange={(e) => {
                    setReason(e.target.value);
                    if (reasonError) setReasonError(null);
                  }}
                />
              )}
            </Field>
            <Button
              variant="danger"
              className="w-full"
              icon={<CircleX size={14} />}
              disabled={disabled}
              disabledReason={disabledReason}
              loading={decide.isPending}
              onClick={() => submit('reject')}
            >
              Reject step
            </Button>
          </>
        )}
      </div>
    </Panel>
  );
}

function ApprovalView({ a }: { a: ApprovalDto }) {
  return (
    <>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {a.stepName}
            <ApprovalStatusPill status={a.status} />
          </span>
        }
        description={`Approval request for step "${a.stepId}" of ${a.workflowName} v${a.versionNumber}.`}
        meta={
          <>
            <RiskBadge risk={a.risk} />
            {a.simulated ? <SimulatedBadge /> : null}
            <span className="font-mono">{a.activityType}</span>
          </>
        }
      />
      {a.simulated ? (
        <div className="mb-4">
          <Callout tone="info" icon={<FlaskConical size={15} />} title="Simulated activity">
            This step only records a simulated result. It performs no real deployment and contacts no external system.
          </Callout>
        </div>
      ) : null}
      {a.status === 'EXPIRED' ? (
        <div className="mb-4">
          <Callout tone="neutral" icon={<TimerOff size={15} />} title="This request expired">
            No decision was made before the expiry time; the execution timed out at this step.
          </Callout>
        </div>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="min-w-0 space-y-4 lg:col-span-2">
          <Panel title="Context">
            <KeyValue
              items={[
                {
                  label: 'Workflow',
                  value: (
                    <Link to={`/workflows/${a.workflowId}`} className="text-accent hover:underline">
                      {a.workflowName}
                    </Link>
                  ),
                },
                { label: 'Version', value: `v${a.versionNumber}` },
                {
                  label: 'Execution',
                  value: (
                    <Link to={`/executions/${a.executionId}`} className="font-mono text-xs text-accent hover:underline">
                      {shortId(a.executionId)}
                    </Link>
                  ),
                },
                { label: 'Step', value: `${a.stepName} (${a.stepId})` },
                { label: 'Requested by', value: a.requestedByName },
                { label: 'Requested at', value: formatDateTime(a.requestedAt) },
                { label: 'Expiry', value: a.status === 'PENDING' ? <ExpiryCountdown expiresAt={a.expiresAt} /> : formatDateTime(a.expiresAt) },
                { label: 'Risk', value: <RiskBadge risk={a.risk} /> },
              ]}
            />
          </Panel>
          <Panel title="Step inputs" description="The exact inputs this step will run with if approved.">
            {Object.keys(a.stepInputs).length === 0 ? (
              <p className="text-[13px] text-muted">This step has no inputs.</p>
            ) : (
              <JsonViewer value={a.stepInputs} label="Step inputs" />
            )}
          </Panel>
        </div>
        <DecisionPanel a={a} />
      </div>
    </>
  );
}
