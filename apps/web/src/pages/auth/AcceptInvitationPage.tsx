import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { ArrowRight, CircleAlert, CircleCheck, Clock, Lock, RefreshCw, UserRound } from 'lucide-react';
import {
  EMAIL_TAKEN,
  INVITATION_INVALID,
  INVITATION_OUTCOME_UNKNOWN,
  displayNameSchema,
  invitationTokenSchema,
  passwordSchema,
  type AcceptInvitationResponse,
  type InvitationPreviewDto,
  type Role,
} from '@forgeops/contracts';
import { api, isApiError } from '../../lib/api';
import { buttonClasses, Button } from '../../components/ui/Button';
import { Field, Input } from '../../components/ui/Form';
import { PasswordInput } from '../../components/ui/PasswordInput';
import { InlineError } from '../../components/ui/States';
import { Spinner } from '../../components/ui/Spinner';
import { formatDateTime } from '../../lib/format';
import { captureInviteToken, forgetInviteToken } from '../../lib/invite-token';
import { AuthCard, AuthLayout } from '../../components/layout/AuthLayout';
import { validationDetailsToFieldErrors } from '../team/InviteMemberDialog';

const ROLE_LABEL: Record<Role, string> = { OWNER: 'Owner', OPERATOR: 'Operator' };
const ROLE_HINT: Record<Role, string> = {
  OWNER: 'Owners manage members, publish workflows, approve and cancel executions.',
  OPERATOR: 'Operators run and observe workflows.',
};

const INVALID_MESSAGE = 'This invitation link is invalid or has expired. Ask your workspace Owner for a new one.';
const EMAIL_TAKEN_MESSAGE = 'An account with this email already exists. Try signing in, or contact your workspace Owner.';
const RATE_LIMITED_MESSAGE = 'Too many attempts with this invitation. Wait a few minutes, then try again.';
const NETWORK_MESSAGE = 'Could not reach ForgeOps. Check your connection and try again.';
const BUSY_MESSAGE = 'The invitation could not be processed right now. Nothing was changed. Try again in a moment.';

type View =
  | { kind: 'loading' }
  | { kind: 'ready'; preview: InvitationPreviewDto }
  | { kind: 'invalid' }
  | { kind: 'email-taken' }
  | { kind: 'rate-limited' }
  | { kind: 'error'; message: string }
  | { kind: 'outcome-unknown' }
  | { kind: 'accepted'; email: string };

interface FieldErrors {
  displayName?: string;
  password?: string;
  confirm?: string;
}

/** The token from the fragment, if it has the documented shape (43 base64url characters); otherwise null. */
function initialToken(): string | null {
  const raw = captureInviteToken();
  return raw && invitationTokenSchema.safeParse(raw).success ? raw : null;
}

/**
 * Public invitation acceptance (ADR-026 §7, §10, §13). The token was removed from the address bar in `main.tsx`
 * before anything else ran; here it lives only in component state, travels only in POST bodies, and is dropped once
 * the invitation is used or found unusable. No session is created: on success the user is sent to sign in.
 */
export function AcceptInvitationPage() {
  const navigate = useNavigate();
  const [token, setToken] = useState<string | null>(initialToken);
  const [view, setView] = useState<View>(() => (token ? { kind: 'loading' } : { kind: 'invalid' }));
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const previewStarted = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstView = useRef(true);

  useEffect(() => {
    document.title = 'Accept invitation · ForgeOps';
    // The component state holds the token now; drop the module's in-memory copy.
    forgetInviteToken();
  }, []);

  // Move focus to the new heading when the page changes state, so screen readers announce it.
  useEffect(() => {
    if (firstView.current) {
      firstView.current = false;
      return;
    }
    if (view.kind !== 'loading' && view.kind !== 'ready') headingRef.current?.focus();
  }, [view.kind]);

  /** A state the token cannot leave: forget it, so nothing keeps the raw value longer than needed. */
  function finish(next: View) {
    setToken(null);
    setPassword('');
    setConfirm('');
    setView(next);
  }

  async function loadPreview(current: string) {
    setView({ kind: 'loading' });
    try {
      const preview = await api.post<InvitationPreviewDto>('/auth/invitations/preview', { token: current }, { skipAuthRedirect: true });
      setDisplayName(preview.displayName ?? '');
      setView({ kind: 'ready', preview });
    } catch (error) {
      if (isApiError(error) && (error.code === INVITATION_INVALID || error.code === 'VALIDATION_FAILED')) finish({ kind: 'invalid' });
      else if (isApiError(error) && error.code === EMAIL_TAKEN) finish({ kind: 'email-taken' });
      else if (isApiError(error) && error.status === 429) setView({ kind: 'rate-limited' });
      else if (isApiError(error) && error.status === 0) setView({ kind: 'error', message: NETWORK_MESSAGE });
      else setView({ kind: 'error', message: 'Could not load this invitation. Try again.' });
    }
  }

  useEffect(() => {
    // Once per page load (also under StrictMode's double effects): every preview counts against the token's limit.
    if (!token || previewStarted.current) return;
    previewStarted.current = true;
    void loadPreview(token);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function validate(): FieldErrors {
    const next: FieldErrors = {};
    if (!displayName.trim()) next.displayName = 'Enter your name.';
    else if (!displayNameSchema.safeParse(displayName).success) next.displayName = 'Name must be at most 100 characters.';
    const pw = passwordSchema.safeParse(password);
    if (!password) next.password = 'Choose a password.';
    else if (!pw.success) next.password = pw.error.issues[0]?.message ?? 'Choose a different password.';
    if (!confirm) next.confirm = 'Enter the password again.';
    else if (password && confirm !== password) next.confirm = 'Passwords do not match.';
    return next;
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (submittingRef.current || !token) return;
    setFormError(null);
    const fieldErrors = validate();
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length > 0) return;

    submittingRef.current = true;
    setSubmitting(true);
    try {
      const result = await api.post<AcceptInvitationResponse>(
        '/auth/invitations/accept',
        { token, displayName: displayNameSchema.parse(displayName), password },
        { skipAuthRedirect: true },
      );
      finish({ kind: 'accepted', email: result.email });
    } catch (error) {
      if (!isApiError(error)) {
        setFormError('Could not create your account. Try again.');
      } else if (error.code === INVITATION_INVALID) {
        finish({ kind: 'invalid' });
      } else if (error.code === EMAIL_TAKEN) {
        finish({ kind: 'email-taken' });
      } else if (error.code === INVITATION_OUTCOME_UNKNOWN) {
        finish({ kind: 'outcome-unknown' });
      } else if (error.code === 'VALIDATION_FAILED') {
        const details = validationDetailsToFieldErrors(error.details);
        if (details.token) finish({ kind: 'invalid' });
        else {
          setErrors({ displayName: details.displayName, password: details.password });
          if (!details.displayName && !details.password) setFormError('Check the form and try again.');
        }
      } else if (error.status === 429) {
        setFormError(RATE_LIMITED_MESSAGE);
      } else if (error.status === 0) {
        setFormError(NETWORK_MESSAGE);
      } else if (error.status === 503) {
        // INVITATION_BUSY or a temporary database failure: rolled back, nothing changed; retrying is safe.
        // A fixed message: the server text is never shown on this public page.
        setFormError(BUSY_MESSAGE);
      } else {
        setFormError('Could not create your account. Try again.');
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  const heading = (text: string) => (
    <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-semibold tracking-tight outline-none">
      {text}
    </h1>
  );

  let content: ReactNode;
  switch (view.kind) {
    case 'loading':
      content = (
        <div role="status" aria-live="polite" className="flex items-center gap-2 py-6 text-sm text-muted">
          <Spinner /> Checking your invitation…
        </div>
      );
      break;
    case 'invalid':
      content = (
        <StatusMessage icon={<CircleAlert size={18} />} tone="danger" heading={heading('Invitation link not valid')}>
          <p>{INVALID_MESSAGE}</p>
          <SignInLink label="Go to sign in" />
        </StatusMessage>
      );
      break;
    case 'email-taken':
      content = (
        <StatusMessage icon={<UserRound size={18} />} tone="warning" heading={heading('You already have an account')}>
          <p>{EMAIL_TAKEN_MESSAGE}</p>
          <SignInLink label="Go to sign in" primary />
        </StatusMessage>
      );
      break;
    case 'rate-limited':
      content = (
        <StatusMessage icon={<Clock size={18} />} tone="warning" heading={heading('Too many attempts')}>
          <p>{RATE_LIMITED_MESSAGE}</p>
          {token ? (
            <Button icon={<RefreshCw size={14} />} onClick={() => void loadPreview(token)}>
              Try again
            </Button>
          ) : null}
        </StatusMessage>
      );
      break;
    case 'error':
      content = (
        <StatusMessage icon={<CircleAlert size={18} />} tone="danger" heading={heading('Something went wrong')}>
          <p>{view.message}</p>
          {token ? (
            <Button icon={<RefreshCw size={14} />} onClick={() => void loadPreview(token)}>
              Try again
            </Button>
          ) : null}
        </StatusMessage>
      );
      break;
    case 'outcome-unknown':
      content = (
        <StatusMessage icon={<CircleAlert size={18} />} tone="warning" heading={heading('Your account may have been created')}>
          <p>Try signing in with the password you chose. If that fails, open the invitation link again.</p>
          <SignInLink label="Go to sign in" primary />
        </StatusMessage>
      );
      break;
    case 'accepted':
      content = (
        <StatusMessage icon={<CircleCheck size={18} />} tone="success" heading={heading('Your account is ready')}>
          <p>
            Sign in as <span className="font-medium text-fg">{view.email}</span> with the password you just chose.
          </p>
          <Button
            variant="primary"
            className="h-10! w-full text-sm!"
            icon={<ArrowRight aria-hidden="true" size={16} />}
            onClick={() => navigate('/login', { state: { email: view.email } })}
          >
            Continue to sign in
          </Button>
        </StatusMessage>
      );
      break;
    case 'ready': {
      const { preview } = view;
      content = (
        <>
          {heading('Accept your invitation')}
          <p className="mt-1.5 text-sm text-muted">Choose your name and password to create your ForgeOps account.</p>

          <form className="mt-7 space-y-5" noValidate onSubmit={(e) => void onSubmit(e)}>
            {formError ? <InlineError>{formError}</InlineError> : null}
            <Field label="Email" hint="Set by the invitation. It cannot be changed.">
              {(p) => <Input {...p} className="h-10! text-sm!" type="email" name="email" autoComplete="username" readOnly value={preview.email} />}
            </Field>
            <div className="rounded-md border border-border bg-surface-2 px-3 py-2 text-[13px]">
              <span className="text-muted">Role: </span>
              <span className="font-medium text-fg">{ROLE_LABEL[preview.role]}</span>
              <p className="mt-0.5 text-xs text-subtle">{ROLE_HINT[preview.role]}</p>
            </div>
            <Field label="Display name" required error={errors.displayName}>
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
            <Field label="Password" required error={errors.password} hint="At least 12 characters.">
              {(p) => (
                <PasswordInput
                  {...p}
                  fieldName="password"
                  className="h-10! text-sm!"
                  name="new-password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              )}
            </Field>
            <Field label="Confirm password" required error={errors.confirm}>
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
            <p className="flex items-center gap-1.5 text-xs text-subtle">
              <Lock aria-hidden="true" size={12} /> This invitation expires {formatDateTime(preview.expiresAt)} and can be used once.
            </p>
            <Button
              type="submit"
              variant="primary"
              className="h-10! w-full text-sm! shadow-sm"
              loading={submitting}
              disabled={submitting}
              icon={<ArrowRight aria-hidden="true" size={16} />}
            >
              {submitting ? 'Creating account…' : 'Create account'}
            </Button>
          </form>
        </>
      );
      break;
    }
  }

  return (
    <AuthLayout>
      <AuthCard>{content}</AuthCard>
      <p className="animate-rise mt-5 text-balance text-center text-xs text-subtle" style={{ animationDelay: '120ms' }}>
        Already have an account?{' '}
        <Link to="/login" className="font-medium text-accent hover:underline">
          Sign in
        </Link>
      </p>
    </AuthLayout>
  );
}

function StatusMessage({
  icon,
  tone,
  heading,
  children,
}: {
  icon: ReactNode;
  tone: 'success' | 'warning' | 'danger';
  heading: ReactNode;
  children: ReactNode;
}) {
  const tones = { success: 'text-success bg-success-soft', warning: 'text-warning bg-warning-soft', danger: 'text-danger bg-danger-soft' } as const;
  return (
    <div className="space-y-4">
      <span aria-hidden="true" className={`inline-flex h-9 w-9 items-center justify-center rounded-full ${tones[tone]}`}>
        {icon}
      </span>
      {heading}
      <div className="space-y-5 text-sm text-muted">{children}</div>
    </div>
  );
}

function SignInLink({ label, primary = false }: { label: string; primary?: boolean }) {
  return (
    <Link to="/login" className={buttonClasses(primary ? 'primary' : 'secondary', 'md', 'h-10! w-full text-sm!')}>
      {label}
    </Link>
  );
}

