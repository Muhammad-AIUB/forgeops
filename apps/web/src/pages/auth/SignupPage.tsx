import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import { ArrowRight, Lock, Mail } from 'lucide-react';
import { displayNameSchema, EMAIL_TAKEN, emailSchema, passwordSchema, workspaceNameSchema } from '@forgeops/contracts';
import { useAuth } from '../../auth/AuthProvider';
import { isApiError } from '../../lib/api';
import { Button } from '../../components/ui/Button';
import { Field, Input } from '../../components/ui/Form';
import { PasswordInput } from '../../components/ui/PasswordInput';
import { InlineError } from '../../components/ui/States';
import { AuthCard, AuthLayout } from '../../components/layout/AuthLayout';
import { validationDetailsToFieldErrors } from '../team/InviteMemberDialog';

interface FieldErrors {
  email?: string;
  displayName?: string;
  workspaceName?: string;
  password?: string;
  confirm?: string;
}

/** User-facing message for a failed sign-up. Fixed texts only: the server message is never shown. */
function signupErrorMessage(error: unknown): string {
  if (!isApiError(error)) return 'Could not create your account. Try again.';
  if (error.status === 429) return 'Too many attempts. Wait a minute and try again.';
  if (error.status === 403 && error.code === 'CSRF_INVALID') return 'Your session security check failed. Reload the page and try again.';
  if (error.status === 0) return 'Could not reach ForgeOps. Check your connection and try again.';
  if (error.status === 503) return 'ForgeOps is temporarily unavailable. Try again in a moment.';
  return 'Could not create your account. Try again.';
}

/**
 * Self-service sign-up (ADR-027). Creates an account and a new, private workspace with the user as its Owner, then
 * signs in. It never joins an existing workspace: team members join through an invitation link (ADR-026).
 */
export function SignupPage() {
  const { me, signup } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [emailTaken, setEmailTaken] = useState(false);
  const [pending, setPending] = useState(false);
  // A ref, not the state: a second submit in the same tick (double click, Enter + click) sees it immediately.
  const pendingRef = useRef(false);

  useEffect(() => {
    document.title = 'Create account · ForgeOps';
  }, []);

  if (me) return <Navigate to="/" replace />;

  function validate(): FieldErrors {
    const next: FieldErrors = {};
    if (!email.trim()) next.email = 'Enter your email address.';
    else if (!emailSchema.safeParse(email).success) next.email = 'Enter a valid email address.';
    if (!displayName.trim()) next.displayName = 'Enter your name.';
    else if (!displayNameSchema.safeParse(displayName).success) next.displayName = 'Name must be at most 100 characters.';
    if (workspaceName.trim() && !workspaceNameSchema.safeParse(workspaceName).success) {
      next.workspaceName = 'Workspace name must be at most 100 characters.';
    }
    const pw = passwordSchema.safeParse(password);
    if (!password) next.password = 'Choose a password.';
    else if (!pw.success) next.password = pw.error.issues[0]?.message ?? 'Choose a different password.';
    if (!confirm) next.confirm = 'Enter the password again.';
    else if (password && confirm !== password) next.confirm = 'Passwords do not match.';
    return next;
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (pendingRef.current) return;
    setFormError(null);
    setEmailTaken(false);
    const fieldErrors = validate();
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length > 0) return;

    pendingRef.current = true;
    setPending(true);
    try {
      await signup({
        email: emailSchema.parse(email),
        displayName: displayNameSchema.parse(displayName),
        password,
        ...(workspaceName.trim() ? { workspaceName: workspaceNameSchema.parse(workspaceName) } : {}),
      });
      navigate('/', { replace: true });
    } catch (error) {
      if (isApiError(error) && error.code === EMAIL_TAKEN) {
        setEmailTaken(true);
      } else if (isApiError(error) && error.code === 'VALIDATION_FAILED') {
        const details = validationDetailsToFieldErrors(error.details);
        setErrors({ email: details.email, displayName: details.displayName, workspaceName: details.workspaceName, password: details.password });
        if (!details.email && !details.displayName && !details.workspaceName && !details.password) setFormError('Check the form and try again.');
      } else {
        setFormError(signupErrorMessage(error));
      }
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  return (
    <AuthLayout>
      <AuthCard>
        <h1 className="text-2xl font-semibold tracking-tight">Create your account</h1>
        <p className="mt-1.5 text-sm text-muted">You get your own private workspace. Invite teammates to it any time.</p>

        <form className="mt-7 space-y-5" noValidate onSubmit={(e) => void onSubmit(e)}>
          {formError ? <InlineError>{formError}</InlineError> : null}
          {emailTaken ? (
            <InlineError>
              An account with this email already exists.{' '}
              <Link to="/login" state={{ email: email.trim().toLowerCase() }} className="font-medium underline">
                Sign in instead
              </Link>
              , or use your invitation link.
            </InlineError>
          ) : null}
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
          <Field label="Display name" error={errors.displayName} required>
            {(p) => (
              <Input
                {...p}
                className="h-10! text-sm!"
                name="name"
                autoComplete="name"
                maxLength={100}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            )}
          </Field>
          <Field label="Workspace name" error={errors.workspaceName} hint="Optional. You can use your team or company name.">
            {(p) => (
              <Input
                {...p}
                className="h-10! text-sm!"
                name="workspace"
                autoComplete="organization"
                maxLength={100}
                placeholder={displayName.trim() ? `${displayName.trim()}'s workspace` : undefined}
                value={workspaceName}
                onChange={(e) => setWorkspaceName(e.target.value)}
              />
            )}
          </Field>
          <Field label="Password" error={errors.password} hint="At least 12 characters." required>
            {(p) => (
              <PasswordInput
                {...p}
                fieldName="password"
                leadingIcon={<Lock size={16} />}
                className="h-10! text-sm!"
                name="new-password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
          <Field label="Confirm password" error={errors.confirm} required>
            {(p) => (
              <PasswordInput
                {...p}
                fieldName="password confirmation"
                className="h-10! text-sm!"
                name="confirm-password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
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
            {pending ? 'Creating account…' : 'Create account'}
          </Button>
        </form>
      </AuthCard>

      <div className="animate-rise mt-5 space-y-1.5 text-balance text-center text-xs text-subtle" style={{ animationDelay: '120ms' }}>
        <p className="text-sm text-muted">
          Already have an account?{' '}
          <Link to="/login" className="font-medium text-accent hover:underline">
            Sign in
          </Link>
        </p>
        <p>Joining a team? Open the invitation link a workspace Owner sent you instead of creating an account.</p>
      </div>
    </AuthLayout>
  );
}
