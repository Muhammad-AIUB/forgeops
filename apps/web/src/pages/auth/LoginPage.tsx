import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router';
import { ArrowRight, Info, Lock, Mail } from 'lucide-react';
import { loginRequestSchema } from '@forgeops/contracts';
import { useAuth, type LoginNotice } from '../../auth/AuthProvider';
import { isApiError } from '../../lib/api';
import { safeNextPath } from '../../lib/format';
import { Button } from '../../components/ui/Button';
import { Field, Input } from '../../components/ui/Form';
import { PasswordInput } from '../../components/ui/PasswordInput';
import { InlineError } from '../../components/ui/States';
import { AuthCard, AuthLayout } from '../../components/layout/AuthLayout';

/** Email handed over by the invitation page through router state (never the URL, ADR-026 §7). */
function emailFromState(state: unknown): string {
  if (typeof state !== 'object' || state === null) return '';
  const email = (state as { email?: unknown }).email;
  return typeof email === 'string' && email.length <= 254 ? email : '';
}

const NOTICES: Record<LoginNotice, string> = {
  'session-expired': 'Your session has ended. Sign in again to continue.',
  'signed-out': 'You have signed out.',
};

/** Why the user landed here (session ended, signed out), handed over through router state. */
function noticeFromState(state: unknown): string | null {
  if (typeof state !== 'object' || state === null) return null;
  const notice = (state as { notice?: unknown }).notice;
  return typeof notice === 'string' && notice in NOTICES ? NOTICES[notice as LoginNotice] : null;
}

/** User-facing message for a failed sign-in. Never echoes the server message or reveals whether the account exists. */
function loginErrorMessage(error: unknown): string {
  if (!isApiError(error)) return 'Sign-in failed. Try again.';
  if (error.status === 429) return 'Too many sign-in attempts. Wait a minute and try again.';
  // Generic on purpose: unknown email, wrong password and deactivated account look the same.
  if (error.status === 401 || error.status === 400) return 'Invalid email or password.';
  if (error.status === 403 && error.code === 'CSRF_INVALID') return 'Your session security check failed. Reload the page and try again.';
  if (error.status === 0) return 'Could not reach ForgeOps. Check your connection and try again.';
  if (error.status === 503) return 'ForgeOps is temporarily unavailable. Try again in a moment.';
  return 'Sign-in failed. Try again.';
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
  const [notice, setNotice] = useState(() => noticeFromState(location.state));
  const [email, setEmail] = useState(prefilledEmail);
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.title = 'Sign in · ForgeOps';
  }, []);

  if (me) return <Navigate to={next} replace />;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    // A ref, not the state: a second submit in the same tick (double click, Enter + click) sees it immediately.
    if (pendingRef.current) return;
    setFormError(null);
    setNotice(null);
    const fieldErrors: FieldErrors = {};
    if (!email.trim()) fieldErrors.email = 'Enter your email address.';
    if (!password) fieldErrors.password = 'Enter your password.';
    const parsed = loginRequestSchema.safeParse({ email, password });
    if (!parsed.success && !fieldErrors.email && parsed.error.issues.some((i) => i.path[0] === 'email')) {
      fieldErrors.email = 'Enter a valid email address.';
    }
    setErrors(fieldErrors);
    if (fieldErrors.email || fieldErrors.password || !parsed.success) return;

    pendingRef.current = true;
    setPending(true);
    try {
      await login(parsed.data);
      navigate(next, { replace: true });
    } catch (error) {
      setPassword('');
      setFormError(loginErrorMessage(error));
      passwordRef.current?.focus();
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  return (
    <AuthLayout>
      <AuthCard>
        <h1 className="text-2xl font-semibold tracking-tight">Welcome back</h1>
        <p className="mt-1.5 text-sm text-muted">Sign in to continue to your ForgeOps workspace.</p>

        <form className="mt-7 space-y-5" noValidate onSubmit={(e) => void onSubmit(e)}>
          {notice && !formError ? (
            <p role="status" className="flex items-start gap-2 rounded-md border border-border bg-surface-2 px-3 py-2 text-[13px] text-fg">
              <Info aria-hidden="true" size={16} className="mt-px shrink-0 text-muted" />
              {notice}
            </p>
          ) : null}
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
              <PasswordInput
                {...p}
                ref={passwordRef}
                leadingIcon={<Lock size={16} />}
                className="h-10! text-sm!"
                name="password"
                autoComplete="current-password"
                autoFocus={!!prefilledEmail}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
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

      <div className="animate-rise mt-5 space-y-1.5 text-balance text-center text-xs text-subtle" style={{ animationDelay: '120ms' }}>
        <p className="text-sm text-muted">
          New to ForgeOps?{' '}
          <Link to="/signup" className="font-medium text-accent hover:underline">
            Create an account
          </Link>
        </p>
        <p>Joining a team? Open the invitation link a workspace Owner sent you instead of creating an account.</p>
      </div>
    </AuthLayout>
  );
}
