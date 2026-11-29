import type { ActivityDto, ActivityInputField, DefinitionIssue } from '@forgeops/contracts';
import { DEFINITION_LIMITS } from '@forgeops/contracts';
import { Checkbox, Field, Input, Select, Switch, Textarea } from '../../../components/ui/Form';
import { Panel } from '../../../components/ui/Panel';
import { RiskBadge, SimulatedBadge, UnavailableBadge } from '../../../components/domain/status';
import type { BuilderStep } from './builder-model';

type StepIssue = DefinitionIssue & { field: string | null };

function fieldError(issues: StepIssue[], field: string): string | null {
  return issues.find((i) => i.field === field)?.message ?? null;
}

function isEmpty(v: unknown) {
  return v === undefined || v === null || v === '';
}

function InputControl({
  field,
  value,
  onChange,
  error,
}: {
  field: ActivityInputField;
  value: unknown;
  onChange: (v: unknown) => void;
  error: string | null;
}) {
  const hint = [field.description, field.type === 'number' && (field.min !== undefined || field.max !== undefined) ? `Range ${field.min ?? '−∞'}–${field.max ?? '∞'}` : null]
    .filter(Boolean)
    .join(' · ');
  const message = error && field.required && isEmpty(value) ? 'This field is required.' : error;

  if (field.type === 'boolean') {
    return (
      <div>
        <Checkbox label={field.label} description={field.description} checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        {message ? <p className="mt-1 text-xs text-danger">{message}</p> : null}
      </div>
    );
  }

  return (
    <Field label={field.label} required={field.required} hint={hint || undefined} error={message}>
      {(p) => {
        switch (field.type) {
          case 'text':
            return (
              <Textarea
                {...p}
                rows={4}
                className="font-mono text-xs"
                maxLength={field.maxLength}
                placeholder={field.placeholder}
                value={typeof value === 'string' ? value : ''}
                onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
              />
            );
          case 'number':
            return (
              <Input
                {...p}
                type="number"
                inputMode="numeric"
                min={field.min}
                max={field.max}
                className="w-40 tabular-nums"
                placeholder={field.placeholder}
                value={typeof value === 'number' ? String(value) : ''}
                onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
              />
            );
          case 'select':
            return (
              <Select {...p} className="w-56" value={typeof value === 'string' ? value : ''} onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}>
                <option value="">{field.required ? 'Choose…' : 'Default'}</option>
                {(field.options ?? []).map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </Select>
            );
          default:
            return (
              <Input
                {...p}
                maxLength={field.maxLength}
                placeholder={field.placeholder}
                value={typeof value === 'string' ? value : ''}
                onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
              />
            );
        }
      }}
    </Field>
  );
}

export function StepEditor({
  step,
  index,
  activity,
  issues,
  onChange,
  onInput,
  onApproval,
}: {
  step: BuilderStep;
  index: number;
  activity: ActivityDto | undefined;
  issues: StepIssue[];
  onChange: (patch: Partial<BuilderStep>) => void;
  onInput: (name: string, value: unknown) => void;
  onApproval: (on: boolean) => void;
}) {
  const registryRequired = activity?.approvalRequired ?? false;
  const approvalOn = registryRequired || step.requiresApproval === true;
  const activityIssue = fieldError(issues, 'activityType');
  return (
    <Panel
      title={`Step ${index + 1} · ${step.name || 'Untitled'}`}
      description={
        <span className="font-mono">
          {step.activityType}@{step.activityVersion}
        </span>
      }
    >
      <div className="space-y-5">
        {activity ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <RiskBadge risk={activity.risk} />
            {activity.simulated ? <SimulatedBadge /> : null}
            {activity.availability.status !== 'available' ? <UnavailableBadge reason={activity.availability.reason} /> : null}
            <span className="text-xs text-subtle">
              Timeout {activity.timeoutSeconds}s · up to {activity.retry.maximumAttempts} attempts
            </span>
          </div>
        ) : null}
        {activityIssue ? <p className="text-xs text-danger" role="alert">{activityIssue}</p> : null}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Step name" required error={fieldError(issues, 'name')}>
            {(p) => <Input {...p} value={step.name} maxLength={DEFINITION_LIMITS.maxStepNameLength} onChange={(e) => onChange({ name: e.target.value })} />}
          </Field>
          <Field label="Step ID" required error={fieldError(issues, 'id')} hint="Lowercase letters, digits and dashes; starts with a letter. Unique in this workflow.">
            {(p) => <Input {...p} className="font-mono" value={step.id} maxLength={63} onChange={(e) => onChange({ id: e.target.value.trim() })} />}
          </Field>
        </div>

        <fieldset className="space-y-4">
          <legend className="eyebrow mb-2">Inputs</legend>
          {activity && activity.inputFields.length > 0 ? (
            activity.inputFields.map((f) => (
              <InputControl key={f.name} field={f} value={step.inputs[f.name]} onChange={(v) => onInput(f.name, v)} error={fieldError(issues, `inputs.${f.name}`)} />
            ))
          ) : (
            <p className="text-[13px] text-muted">{activity ? 'This activity takes no inputs.' : 'Activity not found in the Registry catalog.'}</p>
          )}
          {fieldError(issues, 'inputs') ? <p className="text-xs text-danger">{fieldError(issues, 'inputs')}</p> : null}
        </fieldset>

        <div className="border-t border-border pt-4">
          <Switch
            label="Require human approval before this step"
            checked={approvalOn}
            disabled={registryRequired}
            onChange={onApproval}
            description={
              registryRequired
                ? 'Required by the Activity Registry for this activity. A step can add approval but never remove it.'
                : 'An Owner other than the person who started the execution must approve before the step runs.'
            }
          />
          {fieldError(issues, 'requiresApproval') ? <p className="mt-1 text-xs text-danger">{fieldError(issues, 'requiresApproval')}</p> : null}
        </div>
      </div>
    </Panel>
  );
}
