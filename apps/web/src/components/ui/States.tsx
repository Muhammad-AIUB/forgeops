import type { ReactNode } from 'react';
import { CircleAlert, Lock, RefreshCw } from 'lucide-react';
import { isApiError, errorMessage } from '../../lib/api';
import { cn } from '../../lib/format';
import { Button } from './Button';

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cn('animate-pulse rounded-sm bg-surface-3', className)} />;
}

export function SkeletonText({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <div className={cn('space-y-2', className)} aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} className={cn('h-3', i === lines - 1 ? 'w-2/3' : 'w-full')} />
      ))}
    </div>
  );
}

/** Accessible loading region: one announcement, skeleton visuals. */
export function LoadingBlock({ label = 'Loading', children }: { label?: string; children?: ReactNode }) {
  return (
    <div role="status" aria-live="polite" aria-busy="true" aria-label={label}>
      <span className="sr-only">{label}</span>
      {children ?? <SkeletonText lines={4} />}
    </div>
  );
}

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ icon, title, description, action, className }: EmptyStateProps) {
  return (
    <div className={cn('flex flex-col items-center justify-center gap-2 px-6 py-10 text-center', className)}>
      {icon ? <div className="mb-1 text-subtle">{icon}</div> : null}
      <p className="text-sm font-medium text-fg">{title}</p>
      {description ? <p className="max-w-md text-[13px] text-muted">{description}</p> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

export interface ErrorStateProps {
  error: unknown;
  onRetry?: () => void;
  title?: string;
  className?: string;
  retrying?: boolean;
}

export function ErrorState({ error, onRetry, title, className, retrying }: ErrorStateProps) {
  const forbidden = isApiError(error) && error.status === 403;
  const notFound = isApiError(error) && error.status === 404;
  const requestId = isApiError(error) ? error.requestId : undefined;
  return (
    <div role="alert" className={cn('flex flex-col items-center justify-center gap-2 px-6 py-10 text-center', className)}>
      <div className={forbidden ? 'text-subtle' : 'text-danger'}>{forbidden ? <Lock size={20} /> : <CircleAlert size={20} />}</div>
      <p className="text-sm font-medium text-fg">
        {title ?? (forbidden ? 'You do not have access to this' : notFound ? 'Not found' : 'Could not load this data')}
      </p>
      <p className="max-w-md text-[13px] text-muted">{errorMessage(error)}</p>
      {requestId ? <p className="font-mono text-[11px] text-subtle">Request ID {requestId}</p> : null}
      {onRetry && !forbidden && !notFound ? (
        <Button size="sm" className="mt-2" icon={<RefreshCw size={13} />} onClick={onRetry} loading={retrying}>
          Retry
        </Button>
      ) : null}
    </div>
  );
}

export function InlineError({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-[13px] text-danger">
      <CircleAlert size={15} className="mt-0.5 shrink-0" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export function Callout({ tone = 'info', icon, title, children, action }: { tone?: 'info' | 'warning' | 'neutral' | 'danger'; icon?: ReactNode; title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  const tones = {
    info: 'border-info/30 bg-info-soft',
    warning: 'border-warning/35 bg-warning-soft',
    neutral: 'border-border bg-surface-2',
    danger: 'border-danger/30 bg-danger-soft',
  } as const;
  const iconTone = { info: 'text-info', warning: 'text-warning', neutral: 'text-muted', danger: 'text-danger' } as const;
  return (
    <div className={cn('flex flex-wrap items-start gap-3 rounded-md border px-3.5 py-2.5', tones[tone])}>
      {icon ? <div className={cn('mt-0.5 shrink-0', iconTone[tone])}>{icon}</div> : null}
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium text-fg">{title}</p>
        {children ? <div className="mt-0.5 text-[13px] text-muted">{children}</div> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
