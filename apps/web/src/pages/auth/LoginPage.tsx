import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Navigate, useLocation, useNavigate, useSearchParams } from 'react-router';
import { ArrowRight, Eye, EyeOff, Lock, Mail } from 'lucide-react';
import { loginRequestSchema } from '@forgeops/contracts';
import { useAuth } from '../../auth/AuthProvider';
import { isApiError } from '../../lib/api';
import { safeNextPath } from '../../lib/format';
import { Button } from '../../components/ui/Button';
import { Field, Input } from '../../components/ui/Form';
import { InlineError } from '../../components/ui/States';
import { AuthCard, AuthLayout } from '../../components/layout/AuthLayout';

/** Email handed over by the invitation page through router state (never the URL, ADR-026 §7). */
function emailFromState(state: unknown): string {
  if (typeof state !== 'object' || state === null) return '';
  const email = (state as { email?: unknown }).email;
  return typeof email === 'string' && email.length <= 254 ? email : '';
}

interface FieldErrors {
  email?: string;
  password?: string;
}

export function LoginPage() {
  const { me, login } = useAuth();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const next = safeNextPath(params.get('next'));
  const [prefilledEmail] = useState(() => emailFromState(location.state));
  const [email, setEmail] = useState(prefilledEmail);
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
    <AuthLayout>
      <AuthCard>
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
                  autoFocus={!prefilledEmail}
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
                  autoFocus={!!prefilledEmail}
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
      </AuthCard>

      <p className="animate-rise mt-5 text-balance text-center text-xs text-subtle" style={{ animationDelay: '120ms' }}>
        Access is by invitation. If a workspace Owner invited you, open the invitation link you received.
      </p>
    </AuthLayout>
  );
}
