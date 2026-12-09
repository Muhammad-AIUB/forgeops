import { useEffect, useState, type FormEvent } from 'react';
import { Copy, TriangleAlert } from 'lucide-react';
import { EMAIL_TAKEN, ROLES, createInvitationRequestSchema, type Role } from '@forgeops/contracts';
import { useCreateInvitation } from '../../api/queries';
import { errorMessage, isApiError } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import { invitationLink } from '../../lib/invite-token';
import { Button } from '../../components/ui/Button';
import { Dialog } from '../../components/ui/Dialog';
import { Field, Input, Select } from '../../components/ui/Form';
import { Callout, InlineError } from '../../components/ui/States';
import { useToast } from '../../components/ui/Toast';

export const ROLE_LABEL: Record<Role, string> = { OWNER: 'Owner', OPERATOR: 'Operator' };

interface FormState {
  email: string;
  displayName: string;
  role: Role;
}

/** What the one-time panel shows. Lives only in this component's state; cleared on close (ADR-026 §13). */
interface CreatedLink {
  link: string;
  email: string;
  role: Role;
  expiresAt: string;
}

/**
 * Shown when the invited email already has an account. One email belongs to one workspace (ADR-027), so the account
 * is either a member of this workspace (possibly deactivated) or lives in another one, where the Team page cannot help.
 */
export const EMAIL_TAKEN_MESSAGE =
  'An account with this email already exists. If it is a deactivated member of this workspace, reactivate it on the Team page. ' +
  'An account that belongs to another workspace cannot be invited: ask the person for a different email address.';

const EMPTY_FORM: FormState = { email: '', displayName: '', role: 'OPERATOR' };

/** `{ path, message }[]` from a 400 VALIDATION_FAILED body, as field errors. */
export function validationDetailsToFieldErrors(details: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(details)) return out;
  for (const d of details as unknown[]) {
    if (typeof d !== 'object' || d === null) continue;
    const { path, message } = d as { path?: unknown; message?: unknown };
    if (typeof path === 'string' && typeof message === 'string' && !out[path]) out[path] = message;
  }
  return out;
}

export function InviteMemberDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const createInvitation = useCreateInvitation();
  const toast = useToast();
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [created, setCreated] = useState<CreatedLink | null>(null);

  useEffect(() => {
    if (open) {
      setForm(EMPTY_FORM);
      setErrors({});
      setFormError(null);
      setCreated(null);
    }
  }, [open]);

  // The link must not outlive the panel: it is cleared on close, and leaving the page unmounts this state.
  function close() {
    setCreated(null);
    onClose();
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (pending) return;
    setFormError(null);
    const parsed = createInvitationRequestSchema.safeParse({
      email: form.email,
      role: form.role,
      displayName: form.displayName.trim() ? form.displayName : undefined,
    });
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? '_');
        if (fieldErrors[key]) continue;
        if (key === 'email') fieldErrors.email = form.email.trim() ? 'Enter a valid email address.' : 'Enter the email address to invite.';
        else if (key === 'displayName') fieldErrors.displayName = 'Display name must be at most 100 characters.';
        else fieldErrors[key] = issue.message;
      }
      setErrors(fieldErrors);
      return;
    }
    setErrors({});
    setPending(true);
    try {
      const result = await createInvitation(parsed.data);
      setCreated({
        link: invitationLink(result.token),
        email: result.invitation.email,
        role: result.invitation.role,
        expiresAt: result.invitation.expiresAt,
      });
    } catch (error) {
      if (isApiError(error) && error.code === EMAIL_TAKEN) {
        // The account may be a member here or belong to another workspace (ADR-027); the API does not say which.
        setErrors({ email: EMAIL_TAKEN_MESSAGE });
      } else if (isApiError(error) && error.code === 'VALIDATION_FAILED') {
        const fieldErrors = validationDetailsToFieldErrors(error.details);
        setErrors(fieldErrors);
        if (Object.keys(fieldErrors).length === 0) setFormError(errorMessage(error));
      } else {
        // INVITATION_LIMIT, permission, network and other errors: the API message explains what to do.
        setFormError(errorMessage(error));
      }
    } finally {
      setPending(false);
    }
  }

  async function copyLink() {
    if (!created) return;
    try {
      // Only on an explicit click; the clipboard is never read and never cleared by the app (ADR-026 §13).
      await navigator.clipboard.writeText(created.link);
      toast.success('Link copied');
    } catch {
      toast.error('Could not copy the link. Select it and copy it manually.');
    }
  }

  if (created) {
    return (
      <Dialog
        open={open}
        onClose={close}
        title="Invitation created"
        description={`Send this link to ${created.email}. It signs them up as ${ROLE_LABEL[created.role]}.`}
        footer={
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        }
      >
        <div className="space-y-4">
          <Callout tone="warning" icon={<TriangleAlert size={15} />} title="This link is shown only once">
            Copy it now. Send it through a private channel, such as a direct message, and never paste it anywhere public.
            Anyone with the link can create this account until it is used, revoked or expires. A lost link cannot be shown
            again: revoke the invitation and invite again.
          </Callout>
          <Field label="Invitation link" hint={`Expires ${formatDateTime(created.expiresAt)}. It can be used once.`}>
            {(p) => (
              <div className="flex gap-2">
                <Input
                  {...p}
                  readOnly
                  value={created.link}
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono text-xs!"
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button icon={<Copy size={14} />} onClick={() => void copyLink()}>
                  Copy
                </Button>
              </div>
            )}
          </Field>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Invite member"
      description="Creates a single-use sign-up link. The member chooses their own password. No email is sent: you share the link yourself."
      dismissible={!pending}
      footer={
        <>
          <Button onClick={close} disabled={pending}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="invite-member-form" loading={pending}>
            Create invitation
          </Button>
        </>
      }
    >
      <form id="invite-member-form" noValidate onSubmit={(e) => void submit(e)} className="space-y-4">
        {formError ? <InlineError>{formError}</InlineError> : null}
        <Field label="Email" required error={errors.email}>
          {(p) => <Input {...p} type="email" autoComplete="off" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />}
        </Field>
        <Field label="Display name" error={errors.displayName} hint="Optional. A suggestion the member can change when they accept.">
          {(p) => <Input {...p} value={form.displayName} maxLength={100} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />}
        </Field>
        <Field
          label="Role"
          required
          error={errors.role}
          hint="Owners manage members, publish workflows, approve and cancel. Operators run and observe. The role cannot be changed on a pending invitation."
        >
          {(p) => (
            <Select {...p} value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </form>
    </Dialog>
  );
}
