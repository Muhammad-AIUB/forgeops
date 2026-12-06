import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { Activity, ArrowRight, Eye, EyeOff, Lock, Mail, ServerCog, UserCheck, Workflow, type LucideIcon } from 'lucide-react';
import { loginRequestSchema } from '@forgeops/contracts';
import { useAuth } from '../../auth/AuthProvider';
import { isApiError } from '../../lib/api';
import { safeNextPath } from '../../lib/format';
import { Button } from '../../components/ui/Button';
import { Field, Input } from '../../components/ui/Form';
import { InlineError } from '../../components/ui/States';

interface FieldErrors {
  email?: string;
  password?: string;
}

export function LoginPage() {
  const { me, login } = useAuth();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const next = safeNextPath(params.get('next'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.title = 'Sign in · ForgeOps';
  }, []);

  if (me) return <Navigate to={next} replace />;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (pending) return;
    setFormError(null);
    const fieldErrors: FieldErrors = {};
    if (!email.trim()) fieldErrors.email = 'Enter your email address.';
    if (!password) fieldErrors.password = 'Enter your password.';
    const parsed = loginRequestSchema.safeParse({ email, password });
    if (!parsed.success && !fieldErrors.email && parsed.error.issues.some((i) => i.path[0] === 'email')) {
      fieldErrors.email = 'Enter a valid email address.';
    }
    setErrors(fieldErrors);
    if (fieldErrors.email || fieldErrors.password || !parsed.success) return;

    setPending(true);
    try {
      await login(parsed.data);
      navigate(next, { replace: true });
    } catch (error) {
      setPassword('');
      if (isApiError(error) && error.status === 429) {
        setFormError('Too many sign-in attempts. Wait a minute and try again.');
      } else if (isApiError(error) && (error.status === 401 || error.status === 400)) {
        // Generic on purpose: never reveal whether the email exists.
        setFormError('Invalid email or password.');
      } else if (isApiError(error) && error.status === 0) {
        setFormError('Could not reach ForgeOps. Check your connection and try again.');
      } else {
        setFormError('Sign-in failed. Try again.');
      }
      passwordRef.current?.focus();
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="grid min-h-full lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]">
      {/* Form column. It comes first in the DOM so keyboard and screen-reader users reach the form before the marketing panel. */}
      <main className="login-form-bg flex min-h-full flex-col justify-center bg-bg px-4 py-10 sm:px-8 lg:order-2 lg:px-12">
        <div className="mx-auto w-full max-w-[26rem]">
          <div className="animate-rise mb-8 lg:hidden">
            <BrandLockup />
            <p className="mt-3 text-[13px] text-muted">Orchestrate workflows. Simplify execution.</p>
          </div>

          <div className="animate-rise rounded-xl sm:border sm:border-border sm:bg-surface sm:p-8 sm:shadow-sm" style={{ animationDelay: '60ms' }}>
            <h1 className="text-2xl font-semibold tracking-tight">Welcome back</h1>
            <p className="mt-1.5 text-sm text-muted">Sign in to continue to your ForgeOps workspace.</p>

            <form className="mt-7 space-y-5" noValidate onSubmit={(e) => void onSubmit(e)}>
              {formError ? <InlineError>{formError}</InlineError> : null}
              <Field label="Email" error={errors.email} required>
                {(p) => (
                  <div className="relative">
                    <Mail aria-hidden="true" size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" />
                    <Input
                      {...p}
                      className="h-10! pl-9 text-sm!"
                      type="email"
                      name="email"
                      autoComplete="username"
                      placeholder="you@company.com"
                      autoFocus
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </div>
                )}
              </Field>
              <Field label="Password" error={errors.password} required>
                {(p) => (
                  <div className="relative">
                    <Lock aria-hidden="true" size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" />
                    <Input
                      {...p}
                      ref={passwordRef}
                      className="h-10! pl-9 pr-[4.75rem] text-sm!"
                      type={showPassword ? 'text' : 'password'}
                      name="password"
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      aria-controls={p.id}
                      onClick={() => setShowPassword((v) => !v)}
                      className="absolute right-1.5 top-1/2 inline-flex h-7 -translate-y-1/2 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                    >
                      {showPassword ? <EyeOff aria-hidden="true" size={14} /> : <Eye aria-hidden="true" size={14} />}
                      {showPassword ? 'Hide' : 'Show'}
                    </button>
                  </div>
                )}
              </Field>
              <Button
                type="submit"
                variant="primary"
                className="h-10! w-full text-sm! shadow-sm"
                loading={pending}
                disabled={pending}
                icon={<ArrowRight aria-hidden="true" size={16} />}
              >
                {pending ? 'Signing in…' : 'Sign in'}
              </Button>
            </form>
          </div>

          <p className="animate-rise mt-5 text-balance text-center text-xs text-subtle" style={{ animationDelay: '120ms' }}>
            Accounts are created by a workspace Owner. There is no self-service sign-up.
          </p>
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