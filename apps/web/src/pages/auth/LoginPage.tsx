import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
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
    <div className="flex min-h-full items-center justify-center bg-bg px-4 py-12">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center gap-2">
          <span aria-hidden="true" className="flex h-7 w-7 items-center justify-center rounded-sm bg-accent font-mono text-[13px] font-bold text-accent-fg">
            F
          </span>
          <span className="text-base font-semibold tracking-tight">ForgeOps</span>
        </div>
        <div className="rounded-md border border-border bg-surface p-6">
          <h1 className="text-base font-semibold">Sign in</h1>
          <p className="mt-1 text-[13px] text-muted">Use the account a workspace Owner created for you.</p>
          <form className="mt-5 space-y-4" noValidate onSubmit={(e) => void onSubmit(e)}>
            {formError ? <InlineError>{formError}</InlineError> : null}
            <Field label="Email" error={errors.email} required>
              {(p) => (
                <Input
                  {...p}
                  type="email"
                  name="email"
                  autoComplete="username"
                  autoFocus
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              )}
            </Field>
            <Field label="Password" error={errors.password} required>
              {(p) => (
                <Input
                  {...p}
                  ref={passwordRef}
                  type="password"
                  name="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              )}
            </Field>
            <Button type="submit" variant="primary" className="w-full" loading={pending} disabled={pending}>
              {pending ? 'Signing in…' : 'Sign in'}
            </Button>
          </form>
        </div>
        <p className="mt-4 text-center text-xs text-subtle">Accounts are created by a workspace Owner. There is no self-service sign-up.</p>
      </div>
    </div>
  );
}
