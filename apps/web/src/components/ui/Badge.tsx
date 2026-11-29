import type { ReactNode } from 'react';
import { cn } from '../../lib/format';

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';

const tones: Record<Tone, string> = {
  neutral: 'border-border-strong bg-surface-2 text-muted',
  accent: 'border-accent/35 bg-accent-soft text-accent',
  success: 'border-success/30 bg-success-soft text-success',
  warning: 'border-warning/35 bg-warning-soft text-warning',
  danger: 'border-danger/30 bg-danger-soft text-danger',
  info: 'border-info/30 bg-info-soft text-info',
};

export interface BadgeProps {
  tone?: Tone;
  icon?: ReactNode;
  children: ReactNode;
  className?: string;
  title?: string;
  mono?: boolean;
}

export function Badge({ tone = 'neutral', icon, children, className, title, mono }: BadgeProps) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm border px-1.5 text-[11.5px] font-medium leading-none',
        mono && 'font-mono text-[11px]',
        tones[tone],
        className,
      )}
    >
      {icon}
      {children}
    </span>
  );
}

/** Small numeric count, e.g. the pending approvals badge in the sidebar. */
export function CountBadge({ count, label, tone = 'accent' }: { count: number; label: string; tone?: 'accent' | 'danger' }) {
  if (count <= 0) return null;
  return (
    <span
      aria-label={label}
      className={cn(
        'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[11px] font-semibold tabular-nums',
        tone === 'accent' ? 'bg-accent text-accent-fg' : 'bg-danger text-white',
      )}
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}
