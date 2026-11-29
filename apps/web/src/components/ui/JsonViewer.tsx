import { useMemo, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { cn } from '../../lib/format';
import { IconButton } from './Button';

const TOKEN = /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g;

function highlight(json: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let i = 0;
  for (const match of json.matchAll(TOKEN)) {
    const index = match.index ?? 0;
    if (index > last) out.push(json.slice(last, index));
    const token = match[0];
    let cls = 'text-info';
    if (token.startsWith('"')) cls = match[2] ? 'text-fg font-medium' : 'text-success';
    else if (token === 'true' || token === 'false') cls = 'text-warning';
    else if (token === 'null') cls = 'text-subtle';
    out.push(
      <span key={i++} className={cls}>
        {token}
      </span>,
    );
    last = index + token.length;
  }
  if (last < json.length) out.push(json.slice(last));
  return out;
}

export interface JsonViewerProps {
  value: unknown;
  className?: string;
  maxHeight?: number;
  label?: string;
}

export function JsonViewer({ value, className, maxHeight = 360, label = 'JSON' }: JsonViewerProps) {
  const text = useMemo(() => {
    if (value === undefined) return 'undefined';
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }, [value]);
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className={cn('relative rounded-md border border-border bg-surface-2', className)}>
      <div className="absolute right-1 top-1">
        <IconButton
          size="sm"
          label={copied ? 'Copied' : `Copy ${label}`}
          icon={copied ? <Check size={13} /> : <Copy size={13} />}
          onClick={() => void copy()}
        />
      </div>
      <pre
        aria-label={label}
        tabIndex={0}
        style={{ maxHeight }}
        className="overflow-auto px-3 py-2.5 pr-10 font-mono text-[12px] leading-relaxed text-muted"
      >
        <code>{highlight(text)}</code>
      </pre>
    </div>
  );
}
