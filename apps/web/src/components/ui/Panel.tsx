import type { ReactNode } from 'react';
import { cn } from '../../lib/format';

export interface PanelProps {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  /** Remove body padding (tables that run edge to edge). */
  flush?: boolean;
  as?: 'section' | 'div';
  id?: string;
}

export function Panel({ title, description, actions, children, className, bodyClassName, flush, as = 'section', id }: PanelProps) {
  const Tag = as;
  const headingId = id ? `${id}-title` : undefined;
  return (
    <Tag id={id} aria-labelledby={title ? headingId : undefined} className={cn('rounded-md border border-border bg-surface', className)}>
      {title || actions ? (
        <header className="flex min-h-10 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
          <div className="min-w-0">
            {title ? (
              <h2 id={headingId} className="text-[13px] font-semibold text-fg">
                {title}
              </h2>
            ) : null}
            {description ? <p className="text-xs text-subtle">{description}</p> : null}
          </div>
          {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
        </header>
      ) : null}
      <div className={cn(flush ? '' : 'p-4', bodyClassName)}>{children}</div>
    </Tag>
  );
}

/** Alias kept for readability where "card" is the more natural word. */
export const Card = Panel;

export interface KeyValueItem {
  label: ReactNode;
  value: ReactNode;
  mono?: boolean;
}

export function KeyValue({ items, columns = 2, className }: { items: KeyValueItem[]; columns?: 1 | 2 | 3; className?: string }) {
  return (
    <dl
      className={cn(
        'grid gap-x-6 gap-y-3',
        columns === 1 && 'grid-cols-1',
        columns === 2 && 'grid-cols-1 sm:grid-cols-2',
        columns === 3 && 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3',
        className,
      )}
    >
      {items.map((item, i) => (
        <div key={i} className="min-w-0">
          <dt className="eyebrow mb-0.5">{item.label}</dt>
          <dd className={cn('break-words text-[13px] text-fg', item.mono && 'font-mono text-xs')}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
