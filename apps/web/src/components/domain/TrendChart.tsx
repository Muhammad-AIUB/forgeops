import { useState } from 'react';
import type { DashboardSummaryDto } from '@forgeops/contracts';
import { formatNumber } from '../../lib/format';

type TrendPoint = DashboardSummaryDto['trend'][number];

const SERIES = [
  { key: 'completed', label: 'Completed', color: 'var(--c-success)' },
  { key: 'failed', label: 'Failed', color: 'var(--c-danger)' },
  { key: 'other', label: 'Other', color: 'var(--c-chart-other)' },
] as const;

function niceMax(n: number): number {
  if (n <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(n));
  const step = [1, 2, 2.5, 5, 10].map((s) => s * pow).find((s) => s * 4 >= n) ?? pow * 10;
  return step * 4;
}

function shortDate(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/**
 * Stacked daily execution outcomes (last 14 UTC days) drawn with plain SVG.
 * The same data is available to assistive technology as a table.
 */
export function TrendChart({ data }: { data: TrendPoint[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const width = 640;
  const height = 180;
  const pad = { top: 8, right: 8, bottom: 22, left: 30 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const totals = data.map((d) => d.completed + d.failed + d.other);
  const max = niceMax(Math.max(0, ...totals));
  const slot = innerW / Math.max(1, data.length);
  const barW = Math.max(4, Math.min(28, slot * 0.62));
  const y = (v: number) => pad.top + innerH - (v / max) * innerH;
  const ticks = [0, max / 4, max / 2, (3 * max) / 4, max];
  const sum = data.reduce((acc, d) => ({ completed: acc.completed + d.completed, failed: acc.failed + d.failed, other: acc.other + d.other }), {
    completed: 0,
    failed: 0,
    other: 0,
  });
  const hovered = hover !== null ? data[hover] : undefined;

  return (
    <figure className="m-0">
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
        {SERIES.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="h-2.5 w-2.5 rounded-[2px]" style={{ background: s.color }} />
            {s.label}
            <span className="tabular-nums text-subtle">{formatNumber(sum[s.key])}</span>
          </span>
        ))}
        <span className="ml-auto tabular-nums text-subtle" aria-live="polite">
          {hovered
            ? `${shortDate(hovered.date)}: ${hovered.completed} completed · ${hovered.failed} failed · ${hovered.other} other`
            : 'Daily totals, UTC'}
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="h-auto w-full" role="img" aria-label={`Executions per day for the last ${data.length} days`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} stroke="var(--c-border)" strokeDasharray={t === 0 ? undefined : '2 3'} />
            <text x={pad.left - 6} y={y(t)} dy="0.32em" textAnchor="end" fontSize="10" fill="var(--c-subtle)" className="tabular-nums">
              {Number.isInteger(t) ? t : t.toFixed(1)}
            </text>
          </g>
        ))}
        {data.map((d, i) => {
          const x = pad.left + slot * i + (slot - barW) / 2;
          let acc = 0;
          return (
            <g key={d.date} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} opacity={hover === null || hover === i ? 1 : 0.55}>
              <rect x={pad.left + slot * i} y={pad.top} width={slot} height={innerH} fill="transparent" />
              {SERIES.map((s) => {
                const v = d[s.key];
                if (v <= 0) return null;
                const top = y(acc + v);
                const h = y(acc) - top;
                acc += v;
                return <rect key={s.key} x={x} y={top} width={barW} height={Math.max(1, h - 1)} fill={s.color} rx={1} />;
              })}
              {(i % 2 === 0 || data.length <= 7) && (
                <text x={x + barW / 2} y={height - 6} textAnchor="middle" fontSize="10" fill="var(--c-subtle)">
                  {shortDate(d.date)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <table className="sr-only">
        <caption>Executions per day</caption>
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Completed</th>
            <th scope="col">Failed</th>
            <th scope="col">Other</th>
          </tr>
        </thead>
        <tbody>
          {data.map((d) => (
            <tr key={d.date}>
              <th scope="row">{d.date}</th>
              <td>{d.completed}</td>
              <td>{d.failed}</td>
              <td>{d.other}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
