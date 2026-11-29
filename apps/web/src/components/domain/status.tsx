import type { ComponentType } from 'react';
import {
  Ban,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleMinus,
  CircleSlash,
  CircleX,
  Clock,
  FlaskConical,
  Hourglass,
  ShieldAlert,
  TimerOff,
  TriangleAlert,
} from 'lucide-react';
import type { ApprovalStatus, ExecutionStatus, HealthStatus, RiskLevel, StepStatus } from '@forgeops/contracts';
import { Badge, type Tone } from '../ui/Badge';

interface StatusMeta {
  label: string;
  tone: Tone;
  Icon: ComponentType<{ size?: number; className?: string; 'aria-hidden'?: boolean }>;
}

/**
 * The single execution-status vocabulary used across the app (EXECUTION_STATE_MACHINE.md).
 * Every status has a distinct icon and label, so colour is never the only signal.
 */
export const EXECUTION_STATUS_META: Record<ExecutionStatus, StatusMeta> = {
  QUEUED: { label: 'Queued', tone: 'neutral', Icon: Clock },
  RUNNING: { label: 'Running', tone: 'info', Icon: CircleDot },
  WAITING_FOR_APPROVAL: { label: 'Waiting for approval', tone: 'warning', Icon: Hourglass },
  COMPLETED: { label: 'Completed', tone: 'success', Icon: CircleCheck },
  FAILED: { label: 'Failed', tone: 'danger', Icon: CircleX },
  CANCELLING: { label: 'Cancelling', tone: 'warning', Icon: CircleSlash },
  CANCELLED: { label: 'Cancelled', tone: 'neutral', Icon: Ban },
  TIMED_OUT: { label: 'Timed out', tone: 'danger', Icon: TimerOff },
};

export const STEP_STATUS_META: Record<StepStatus, StatusMeta> = {
  PENDING: { label: 'Pending', tone: 'neutral', Icon: CircleDashed },
  WAITING_FOR_APPROVAL: { label: 'Waiting for approval', tone: 'warning', Icon: Hourglass },
  RUNNING: { label: 'Running', tone: 'info', Icon: CircleDot },
  SUCCEEDED: { label: 'Succeeded', tone: 'success', Icon: CircleCheck },
  FAILED: { label: 'Failed', tone: 'danger', Icon: CircleX },
  SKIPPED: { label: 'Skipped', tone: 'neutral', Icon: CircleMinus },
  CANCELLED: { label: 'Cancelled', tone: 'neutral', Icon: Ban },
};

export const APPROVAL_STATUS_META: Record<ApprovalStatus, StatusMeta> = {
  PENDING: { label: 'Pending', tone: 'warning', Icon: Hourglass },
  APPROVED: { label: 'Approved', tone: 'success', Icon: CircleCheck },
  REJECTED: { label: 'Rejected', tone: 'danger', Icon: CircleX },
  EXPIRED: { label: 'Expired', tone: 'neutral', Icon: TimerOff },
  CANCELLED: { label: 'Cancelled', tone: 'neutral', Icon: Ban },
};

export const TONE_TEXT: Record<Tone, string> = {
  neutral: 'text-subtle',
  accent: 'text-accent',
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-danger',
  info: 'text-info',
};

function Pill({ meta }: { meta: StatusMeta }) {
  const { Icon } = meta;
  return (
    <Badge tone={meta.tone} icon={<Icon size={12} aria-hidden />}>
      {meta.label}
    </Badge>
  );
}

export function ExecutionStatusPill({ status }: { status: ExecutionStatus }) {
  return <Pill meta={EXECUTION_STATUS_META[status] ?? EXECUTION_STATUS_META.QUEUED} />;
}

export function StepStatusPill({ status }: { status: StepStatus }) {
  return <Pill meta={STEP_STATUS_META[status] ?? STEP_STATUS_META.PENDING} />;
}

export function ApprovalStatusPill({ status }: { status: ApprovalStatus }) {
  return <Pill meta={APPROVAL_STATUS_META[status] ?? APPROVAL_STATUS_META.PENDING} />;
}

const RISK_TONE: Record<RiskLevel, Tone> = { low: 'neutral', medium: 'warning', high: 'danger' };

export function RiskBadge({ risk }: { risk: RiskLevel }) {
  return (
    <Badge tone={RISK_TONE[risk]} icon={risk === 'low' ? undefined : <TriangleAlert size={11} aria-hidden="true" />}>
      {risk[0]!.toUpperCase() + risk.slice(1)} risk
    </Badge>
  );
}

export function SimulatedBadge() {
  return (
    <Badge tone="info" icon={<FlaskConical size={11} aria-hidden="true" />} title="Simulation only: performs no real external action">
      Simulated
    </Badge>
  );
}

export function ApprovalRequiredBadge({ label = 'Approval required' }: { label?: string }) {
  return (
    <Badge tone="warning" icon={<ShieldAlert size={11} aria-hidden="true" />}>
      {label}
    </Badge>
  );
}

export function UnavailableBadge({ reason }: { reason?: string }) {
  return (
    <Badge tone="neutral" icon={<Ban size={11} aria-hidden="true" />} title={reason}>
      Unavailable
    </Badge>
  );
}

const HEALTH_META: Record<HealthStatus, StatusMeta> = {
  healthy: { label: 'Healthy', tone: 'success', Icon: CircleCheck },
  degraded: { label: 'Degraded', tone: 'warning', Icon: TriangleAlert },
  unhealthy: { label: 'Unhealthy', tone: 'danger', Icon: CircleX },
};

export function HealthPill({ status }: { status: HealthStatus }) {
  return <Pill meta={HEALTH_META[status] ?? HEALTH_META.unhealthy} />;
}

const COMPONENT_META: Record<'up' | 'down' | 'unknown', StatusMeta> = {
  up: { label: 'Up', tone: 'success', Icon: CircleCheck },
  down: { label: 'Down', tone: 'danger', Icon: CircleX },
  unknown: { label: 'Unknown', tone: 'neutral', Icon: CircleDashed },
};

export function ComponentStatusPill({ status }: { status: 'up' | 'down' | 'unknown' }) {
  return <Pill meta={COMPONENT_META[status] ?? COMPONENT_META.unknown} />;
}

export function RoleBadge({ role }: { role: 'OWNER' | 'OPERATOR' }) {
  return <Badge tone={role === 'OWNER' ? 'accent' : 'neutral'}>{role === 'OWNER' ? 'Owner' : 'Operator'}</Badge>;
}
