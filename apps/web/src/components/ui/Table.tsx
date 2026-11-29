import { Fragment, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { cn } from '../../lib/format';
import { Skeleton } from './States';

export type SortOrder = 'asc' | 'desc';
export interface SortState {
  key: string;
  order: SortOrder;
}

export interface Column<T> {
  key: string;
  header: ReactNode;
  cell: (row: T) => ReactNode;
  /** When set, the header becomes a sort button for this server sort key. */
  sortKey?: string;
  align?: 'left' | 'right' | 'center';
  className?: string;
  headerClassName?: string;
  /** Hide on narrow screens. */
  hideBelow?: 'sm' | 'md' | 'lg';
}

export interface DataTableProps<T> {
  columns: Column<T>[];
  rows: T[] | undefined;
  rowKey: (row: T) => string;
  caption: string;
  loading?: boolean;
  sort?: SortState;
  onSortChange?: (sort: SortState) => void;
  empty?: ReactNode;
  skeletonRows?: number;
  rowClassName?: (row: T) => string | undefined;
  /** Optional expanded content rendered in a full-width row below the row. */
  renderExpanded?: (row: T) => ReactNode | null;
}

const hide = { sm: 'hidden sm:table-cell', md: 'hidden md:table-cell', lg: 'hidden lg:table-cell' } as const;
const alignCls = { left: 'text-left', right: 'text-right', center: 'text-center' } as const;

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  caption,
  loading,
  sort,
  onSortChange,
  empty,
  skeletonRows = 5,
  rowClassName,
  renderExpanded,
}: DataTableProps<T>) {
  const showSkeleton = loading && !rows;
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-[13px]" aria-busy={loading || undefined}>
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b border-border bg-surface-2/60">
            {columns.map((col) => {
              const active = sort && col.sortKey && sort.key === col.sortKey;
              const ariaSort = active ? (sort.order === 'asc' ? 'ascending' : 'descending') : col.sortKey ? 'none' : undefined;
              return (
                <th
                  key={col.key}
                  scope="col"
                  aria-sort={ariaSort}
                  className={cn(
                    'eyebrow h-8 whitespace-nowrap px-3 font-semibold',
                    alignCls[col.align ?? 'left'],
                    col.hideBelow && hide[col.hideBelow],
                    col.headerClassName,
                  )}
                >
                  {col.sortKey && onSortChange ? (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 uppercase hover:text-fg"
                      onClick={() =>
                        onSortChange({
                          key: col.sortKey!,
                          order: active && sort.order === 'desc' ? 'asc' : 'desc',
                        })
                      }
                    >
                      {col.header}
                      {active ? (
                        sort.order === 'asc' ? (
                          <ArrowUp size={12} aria-hidden="true" />
                        ) : (
                          <ArrowDown size={12} aria-hidden="true" />
                        )
                      ) : (
                        <ArrowUpDown size={12} aria-hidden="true" className="opacity-50" />
                      )}
                    </button>
                  ) : (
                    col.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {showSkeleton
            ? Array.from({ length: skeletonRows }, (_, i) => (
                <tr key={`sk-${i}`} className="border-b border-border last:border-0">
                  {columns.map((col) => (
                    <td key={col.key} className={cn('h-10 px-3', col.hideBelow && hide[col.hideBelow])}>
                      <Skeleton className="h-3 w-3/4" />
                    </td>
                  ))}
                </tr>
              ))
            : rows?.map((row) => {
                const expanded = renderExpanded?.(row);
                return (
                  <Fragment key={rowKey(row)}>
                    <tr className={cn('border-b border-border last:border-0 hover:bg-surface-2/60', rowClassName?.(row))}>
                      {columns.map((col) => (
                        <td
                          key={col.key}
                          className={cn(
                            'h-10 px-3 py-1.5 align-middle',
                            alignCls[col.align ?? 'left'],
                            col.hideBelow && hide[col.hideBelow],
                            col.className,
                          )}
                        >
                          {col.cell(row)}
                        </td>
                      ))}
                    </tr>
                    {expanded ? (
                      <tr className="border-b border-border bg-surface-2/40">
                        <td colSpan={columns.length} className="px-3 py-3">
                          {expanded}
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
        </tbody>
      </table>
      {!showSkeleton && rows && rows.length === 0 ? empty : null}
    </div>
  );
}
