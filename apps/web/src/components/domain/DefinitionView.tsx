import { ShieldAlert } from 'lucide-react';
import { findActivity, type WorkflowDefinition } from '@forgeops/contracts';
import { Badge } from '../ui/Badge';
import { EmptyState } from '../ui/States';
import { RiskBadge, SimulatedBadge } from './status';

function formatInput(value: unknown): string {
  if (typeof value === 'string') return value.length > 120 ? `${value.slice(0, 120)}…` : value;
  return JSON.stringify(value);
}

/** Read-only view of a definition's sequential steps (published versions are immutable). */
export function DefinitionView({ definition }: { definition: WorkflowDefinition }) {
  if (definition.steps.length === 0) return <EmptyState title="No steps" description="This definition has no steps." />;
  return (
    <ol className="divide-y divide-border">
      {definition.steps.map((step, i) => {
        const activity = findActivity(step.activityType, step.activityVersion);
        const approval = (activity?.approvalRequired ?? false) || step.requiresApproval === true;
        const inputs = Object.entries(step.inputs);
        return (
          <li key={`${step.id}-${i}`} className="flex gap-3 px-4 py-3">
            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-sm border border-border-strong font-mono text-[11px] tabular-nums text-muted">
              {i + 1}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[13px] font-medium">{step.name}</span>
                <span className="font-mono text-[11px] text-subtle">{step.id}</span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <Badge mono>
                  {step.activityType}@{step.activityVersion}
                </Badge>
                {activity ? <RiskBadge risk={activity.risk} /> : <Badge tone="danger">Unknown activity</Badge>}
                {activity?.simulated ? <SimulatedBadge /> : null}
                {approval ? (
                  <Badge tone="warning" icon={<ShieldAlert size={11} aria-hidden="true" />}>
                    {activity?.approvalRequired ? 'Approval (Registry minimum)' : 'Approval (added)'}
                  </Badge>
                ) : null}
              </div>
              {inputs.length > 0 ? (
                <dl className="mt-2 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[max-content_1fr]">
                  {inputs.map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="font-mono text-subtle">{k}</dt>
                      <dd className="break-all font-mono text-muted">{formatInput(v)}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
