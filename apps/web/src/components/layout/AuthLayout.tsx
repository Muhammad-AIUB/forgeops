import type { ReactNode } from 'react';
import { Activity, ServerCog, UserCheck, Workflow, type LucideIcon } from 'lucide-react';

/**
 * Shared layout of the public auth pages (sign-in and invitation acceptance, ADR-026 §10): the form column and the
 * brand panel. The form column comes first in the DOM so keyboard and screen-reader users reach the form before the
 * marketing panel. Loads no third-party script, font, image or frame (ADR-026 §13).
 */
export function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-h-full lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]">
      <main className="login-form-bg flex min-h-full flex-col justify-center bg-bg px-4 py-10 sm:px-8 lg:order-2 lg:px-12">
        <div className="mx-auto w-full max-w-[26rem]">
          <div className="animate-rise mb-8 lg:hidden">
            <BrandLockup />
            <p className="mt-3 text-[13px] text-muted">Orchestrate workflows. Simplify execution.</p>
          </div>
          {children}
        </div>
      </main>

      {/* Brand panel: always dark, desktop only. Everything inside is decorative or marketing copy. */}
      <aside className="login-brand-bg relative hidden overflow-hidden text-zinc-100 lg:order-1 lg:flex lg:flex-col lg:justify-between lg:gap-10 lg:px-12 lg:py-12 xl:px-16 xl:py-14">
        <div aria-hidden="true" className="login-brand-grid pointer-events-none absolute inset-0" />
        <div className="relative">
          <BrandLockup onDark />
        </div>

        <div className="relative max-w-xl">
          <p className="animate-rise font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-[#2fb5a5]">Workflow orchestration platform</p>
          <h2 className="animate-rise mt-4 text-4xl font-semibold leading-[1.1] tracking-tight text-white xl:text-[2.75rem]" style={{ animationDelay: '60ms' }}>
            Orchestrate Workflows.
            <br />
            <span className="text-[#2fb5a5]">Simplify Execution.</span>
          </h2>
          <p className="animate-rise mt-5 max-w-md text-[15px] leading-relaxed text-zinc-300" style={{ animationDelay: '120ms' }}>
            ForgeOps brings workflow orchestration, reliable execution, and human approvals together in one unified platform.
          </p>

          <div className="animate-rise mt-9 hidden rounded-xl border border-white/10 bg-white/[0.03] p-4 shadow-2xl shadow-black/30 backdrop-blur-sm xl:block" style={{ animationDelay: '180ms' }}>
            <PipelineIllustration />
          </div>
        </div>

        <ul className="relative grid gap-x-8 gap-y-5 xl:grid-cols-2">
          {FEATURES.map((f, i) => (
            <li key={f.title} className="animate-rise flex items-start gap-3" style={{ animationDelay: `${240 + i * 60}ms` }}>
              <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#2fb5a5]/10 text-[#2fb5a5] ring-1 ring-inset ring-[#2fb5a5]/25">
                <f.icon size={18} />
              </span>
              <div>
                <p className="text-sm font-medium text-white">{f.title}</p>
                <p className="mt-0.5 text-[13px] leading-snug text-zinc-400">{f.description}</p>
              </div>
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}

/** The card that holds an auth page's heading and form. */
export function AuthCard({ children }: { children: ReactNode }) {
  return (
    <div className="animate-rise rounded-xl sm:border sm:border-border sm:bg-surface sm:p-8 sm:shadow-sm" style={{ animationDelay: '60ms' }}>
      {children}
    </div>
  );
}

const FEATURES: ReadonlyArray<{ icon: LucideIcon; title: string; description: string }> = [
  { icon: Workflow, title: 'Visual workflow orchestration', description: 'Design versioned pipelines step by step.' },
  { icon: ServerCog, title: 'Reliable background execution', description: 'Durable runs with retries and recovery.' },
  { icon: UserCheck, title: 'Human-in-the-loop approvals', description: 'Gate sensitive steps behind a person.' },
  { icon: Activity, title: 'Execution monitoring and audit trails', description: 'Follow every run and every decision.' },
];

/** Brand mark + wordmark. Reuses the "F" mark from the app shell, scaled up for the sign-in page. */
function BrandLockup({ onDark = false }: { onDark?: boolean }) {
  return (
    <div className="flex items-center gap-3">
      <span
        aria-hidden="true"
        className="flex h-10 w-10 items-center justify-center rounded-lg bg-accent font-mono text-lg font-bold text-accent-fg shadow-sm ring-1 ring-inset ring-white/20"
        style={onDark ? { backgroundColor: '#2fb5a5', color: '#07211e' } : undefined}
      >
        F
      </span>
      <span className={onDark ? 'text-xl font-semibold tracking-tight text-white' : 'text-xl font-semibold tracking-tight text-fg'}>ForgeOps</span>
    </div>
  );
}

/** Decorative pipeline: a run branching, converging on an approval gate, then deploying. Purely illustrative. */
function PipelineIllustration() {
  const TEAL = '#2fb5a5';
  const AMBER = '#fbbf24';
  const W = 88;
  const H = 36;
  const nodes: Array<{ x: number; cy: number; label: string; tone: 'done' | 'wait' | 'idle' }> = [
    { x: 6, cy: 128, label: 'Trigger', tone: 'done' },
    { x: 124, cy: 128, label: 'Build', tone: 'done' },
    { x: 242, cy: 76, label: 'Test', tone: 'done' },
    { x: 242, cy: 180, label: 'Scan', tone: 'done' },
    { x: 360, cy: 128, label: 'Approval', tone: 'wait' },
    { x: 478, cy: 128, label: 'Deploy', tone: 'idle' },
  ];
  const doneEdges = ['M94 128H124', 'M212 128C227 128 227 76 242 76', 'M212 128C227 128 227 180 242 180', 'M330 76C345 76 345 128 360 128', 'M330 180C345 180 345 128 360 128'];
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 572 256" className="block h-auto w-full" fill="none">
      {doneEdges.map((d) => (
        <path key={d} d={d} stroke={TEAL} strokeOpacity="0.5" strokeWidth="1.5" />
      ))}
      <path d="M448 128H478" stroke="#fff" strokeOpacity="0.25" strokeWidth="1.5" strokeDasharray="4 8" className="animate-flow" />
      {nodes.map((n) => {
        const y = n.cy - H / 2;
        const color = n.tone === 'done' ? TEAL : n.tone === 'wait' ? AMBER : '#71717a';
        return (
          <g key={n.label}>
            <rect
              x={n.x}
              y={y}
              width={W}
              height={H}
              rx="9"
              fill={n.tone === 'wait' ? 'rgb(251 191 36 / 0.08)' : 'rgb(255 255 255 / 0.04)'}
              stroke={n.tone === 'wait' ? AMBER : '#fff'}
              strokeOpacity={n.tone === 'wait' ? 0.6 : 0.16}
            />
            <circle cx={n.x + 15} cy={n.cy} r="3.5" fill={color} className={n.tone === 'wait' ? 'animate-soft-pulse' : undefined} />
            <text x={n.x + 26} y={n.cy + 4} fill={n.tone === 'idle' ? '#a1a1aa' : '#e4e4e7'} fontSize="11.5" fontFamily="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">
              {n.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
