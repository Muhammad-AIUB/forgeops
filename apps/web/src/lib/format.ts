export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const dateFormat = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: '2-digit' });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function toDate(value: string | number | Date): Date | null {
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const d = toDate(value);
  return d ? dateTimeFormat.format(d) : '—';
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const d = toDate(value);
  return d ? dateFormat.format(d) : '—';
}

export function formatTime(value: string | number | Date | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const d = toDate(value);
  return d ? timeFormat.format(d) : '—';
}

export function formatRelative(value: string | null | undefined, now: number = Date.now()): string {
  if (!value) return '—';
  const d = toDate(value);
  if (!d) return '—';
  const diff = Math.round((d.getTime() - now) / 1000);
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (abs < 45) return rtf.format(diff, 'second');
  if (abs < 45 * 60) return rtf.format(Math.round(diff / 60), 'minute');
  if (abs < 22 * 3600) return rtf.format(Math.round(diff / 3600), 'hour');
  if (abs < 26 * 86400) return rtf.format(Math.round(diff / 86400), 'day');
  return dateFormat.format(d);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const totalSeconds = Math.floor(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

export function durationBetween(start: string | null, end: string | null, now: number = Date.now()): number | null {
  if (!start) return null;
  const s = toDate(start);
  if (!s) return null;
  const e = end ? toDate(end) : new Date(now);
  if (!e) return null;
  return Math.max(0, e.getTime() - s.getTime());
}

/** Countdown text such as "3h 04m 12s"; returns null once the target time has passed. */
export function formatCountdown(target: string, now: number = Date.now()): string | null {
  const d = toDate(target);
  if (!d) return null;
  let remaining = Math.floor((d.getTime() - now) / 1000);
  if (remaining <= 0) return null;
  const days = Math.floor(remaining / 86400);
  remaining -= days * 86400;
  const h = Math.floor(remaining / 3600);
  const m = Math.floor((remaining % 3600) / 60);
  const s = remaining % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return days > 0 ? `${days}d ${h}h ${pad(m)}m` : `${h}h ${pad(m)}m ${pad(s)}s`;
}

export function shortId(id: string | null | undefined): string {
  if (!id) return '—';
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function formatNumber(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  return new Intl.NumberFormat().format(n);
}

export function pluralize(n: number, singular: string, plural = `${singular}s`): string {
  return `${formatNumber(n)} ${n === 1 ? singular : plural}`;
}

/**
 * Only allow in-app relative redirects (prevents open redirects through ?next=). Rejects protocol-relative paths,
 * backslashes and control characters (browsers drop tab/newline from URLs, so "/\t/evil.example" would become
 * "//evil.example"), overlong values, and the public auth pages themselves (/login, /invite).
 */
export function safeNextPath(next: string | null | undefined): string {
  if (!next || next.length > 2048 || !next.startsWith('/') || next.startsWith('//')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(next)) return '/';
  const pathname = next.split(/[?#]/, 1)[0]!.toLowerCase();
  for (const authPage of ['/login', '/signup', '/invite']) {
    if (pathname === authPage || pathname.startsWith(`${authPage}/`)) return '/';
  }
  return next;
}

/** Convert a date-only value (yyyy-mm-dd) to an ISO datetime at the start or end of that local day. */
export function dateInputToIso(value: string, edge: 'start' | 'end'): string | undefined {
  if (!value) return undefined;
  const d = new Date(`${value}T${edge === 'start' ? '00:00:00.000' : '23:59:59.999'}`);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}
