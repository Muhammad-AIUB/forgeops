import { useEffect, useState, type FormEvent } from 'react';
import { MailPlus, UserPlus, Users } from 'lucide-react';
import { createMemberRequestSchema, ROLES, type Role, type UserDto } from '@forgeops/contracts';
import { useCreateMember, useMembers, useSetMemberActive, useUpdateMember } from '../../api/queries';
import { usePageMeta } from '../../app/page-meta';
import { useMe } from '../../auth/AuthProvider';
import { errorMessage } from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { issuesToFieldErrors, toPage, useUrlState } from '../../lib/hooks';
import { Badge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import { ConfirmDialog, Dialog } from '../../components/ui/Dialog';
import { Field, Input, Select } from '../../components/ui/Form';
import { PageHeader } from '../../components/ui/PageHeader';
import { Pagination } from '../../components/ui/Pagination';
import { EmptyState, ErrorState, InlineError } from '../../components/ui/States';
import { DataTable, type Column } from '../../components/ui/Table';
import { useToast } from '../../components/ui/Toast';
import { DebouncedSearch } from '../../components/domain/DebouncedSearch';
import { InvitationsPanel } from './InvitationsPanel';
import { InviteMemberDialog, ROLE_LABEL } from './InviteMemberDialog';

const PAGE_SIZE = 25;

function AddMemberDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [form, setForm] = useState({ email: '', displayName: '', role: 'OPERATOR' as Role, initialPassword: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const create = useCreateMember();
  const toast = useToast();

  useEffect(() => {
    if (open) {
      setForm({ email: '', displayName: '', role: 'OPERATOR', initialPassword: '' });
      setErrors({});
      create.reset();
    }
    // reset only when the dialog opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (create.isPending) return;
    const parsed = createMemberRequestSchema.safeParse(form);
    if (!parsed.success) return setErrors(issuesToFieldErrors(parsed.error.issues));
    setErrors({});
    create.mutate(parsed.data, {
      onSuccess: (u) => {
        toast.success(`${u.displayName} was added. Share the initial password through a secure channel.`);
        onClose();
      },
      onError: () => setForm((f) => ({ ...f, initialPassword: '' })),
    });
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Add member directly"
      description="Creates an account with an initial password that you choose and must share yourself. Prefer an invitation, so the member chooses their own password. The member should change this password after first sign-in."
      dismissible={!create.isPending}
      footer={
        <>
          <Button onClick={onClose} disabled={create.isPending}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="add-member-form" loading={create.isPending}>
            Add member
          </Button>
        </>
      }
    >
      <form id="add-member-form" noValidate onSubmit={submit} className="space-y-4">
        {create.isError ? <InlineError>{errorMessage(create.error)}</InlineError> : null}
        <Field label="Email" required error={errors.email}>
          {(p) => <Input {...p} type="email" autoComplete="off" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />}
        </Field>
        <Field label="Display name" required error={errors.displayName}>
          {(p) => <Input {...p} value={form.displayName} maxLength={100} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />}
        </Field>
        <Field label="Role" required error={errors.role} hint="Owners manage members, publish workflows, approve and cancel. Operators run and observe.">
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
        <Field label="Initial password" required error={errors.initialPassword} hint="At least 12 characters.">
          {(p) => (
            <Input
              {...p}
              type="password"
              autoComplete="new-password"
              value={form.initialPassword}
              onChange={(e) => setForm({ ...form, initialPassword: e.target.value })}
            />
          )}
        </Field>
      </form>
    </Dialog>
  );
}

export function TeamPage() {
  usePageMeta('Team');
  const me = useMe();
  const [state, set] = useUrlState({ q: '', role: '', active: '', page: '1' });
  const page = toPage(state.page);
  const role = state.role === 'OWNER' || state.role === 'OPERATOR' ? state.role : undefined;
  const active = state.active === 'true' || state.active === 'false' ? state.active : undefined;
  const query = useMembers({ page, pageSize: PAGE_SIZE, q: state.q || undefined, role, active });
  const update = useUpdateMember();
  const setActive = useSetMemberActive();
  const toast = useToast();
  const [addOpen, setAddOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [roleChange, setRoleChange] = useState<{ user: UserDto; role: Role } | null>(null);
  const [activeChange, setActiveChange] = useState<UserDto | null>(null);

  const columns: Column<UserDto>[] = [
    {
      key: 'name',
      header: 'Member',
      cell: (u) => (
        <div className="min-w-0">
          <span className="font-medium">
            {u.displayName}
            {u.id === me.id ? <span className="ml-1.5 text-xs font-normal text-subtle">(you)</span> : null}
          </span>
          <div className="truncate text-xs text-subtle">{u.email}</div>
        </div>
      ),
    },
    {
      key: 'role',
      header: 'Role',
      cell: (u) => (
        <Select
          aria-label={`Role for ${u.displayName}`}
          className="h-7 w-32"
          value={u.role}
          disabled={!u.active}
          onChange={(e) => setRoleChange({ user: u, role: e.target.value as Role })}
        >
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABEL[r]}
            </option>
          ))}
        </Select>
      ),
    },
    { key: 'status', header: 'Status', cell: (u) => (u.active ? <Badge tone="success">Active</Badge> : <Badge>Deactivated</Badge>) },
    { key: 'last', header: 'Last sign-in', hideBelow: 'md', cell: (u) => <span className="text-muted">{u.lastLoginAt ? formatRelative(u.lastLoginAt) : 'Never'}</span> },
    {
      key: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      cell: (u) => (
        <Button size="sm" variant={u.active ? 'danger-ghost' : 'secondary'} onClick={() => setActiveChange(u)}>
          {u.active ? 'Deactivate' : 'Reactivate'}
        </Button>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Team"
        description="Members of this workspace and their roles."
        actions={
          <>
            <Button icon={<UserPlus size={14} />} onClick={() => setAddOpen(true)}>
              Add member directly
            </Button>
            <Button variant="primary" icon={<MailPlus size={14} />} onClick={() => setInviteOpen(true)}>
              Invite member
            </Button>
          </>
        }
      />
      <div className="rounded-md border border-border bg-surface">
        <div className="flex flex-wrap items-center gap-3 border-b border-border px-3 py-2.5">
          <DebouncedSearch value={state.q} onChange={(q) => set({ q })} label="Search members" className="w-full sm:w-64" />
          <Select aria-label="Filter by role" className="w-full sm:w-36" value={state.role} onChange={(e) => set({ role: e.target.value })}>
            <option value="">All roles</option>
            <option value="OWNER">Owners</option>
            <option value="OPERATOR">Operators</option>
          </Select>
          <Select aria-label="Filter by status" className="w-full sm:w-36" value={state.active} onChange={(e) => set({ active: e.target.value })}>
            <option value="">Any status</option>
            <option value="true">Active</option>
            <option value="false">Deactivated</option>
          </Select>
        </div>
        {query.isError ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        ) : (
          <>
            <DataTable
              caption="Members"
              columns={columns}
              rows={query.data?.items}
              rowKey={(u) => u.id}
              loading={query.isPending}
              empty={<EmptyState icon={<Users size={22} />} title="No members match these filters" />}
            />
            {query.data && query.data.total > 0 ? (
              <div className="border-t border-border">
                <Pagination page={page} pageSize={PAGE_SIZE} total={query.data.total} onPageChange={(p) => set({ page: String(p) })} />
              </div>
            ) : null}
          </>
        )}
      </div>

      <InvitationsPanel onInvite={() => setInviteOpen(true)} />

      <InviteMemberDialog open={inviteOpen} onClose={() => setInviteOpen(false)} />
      <AddMemberDialog open={addOpen} onClose={() => setAddOpen(false)} />

      <ConfirmDialog
        open={roleChange !== null}
        tone="primary"
        title="Change role?"
        message={
          roleChange
            ? `${roleChange.user.displayName} becomes ${ROLE_LABEL[roleChange.role]}. Their active sessions are signed out and they must sign in again.`
            : ''
        }
        confirmLabel="Change role"
        pending={update.isPending}
        onCancel={() => setRoleChange(null)}
        onConfirm={() => {
          if (!roleChange) return;
          update.mutate(
            { id: roleChange.user.id, body: { role: roleChange.role } },
            {
              onSuccess: () => {
                toast.success('Role updated.');
                setRoleChange(null);
              },
              onError: (e) => {
                // e.g. LAST_OWNER: the API refuses to demote the last active Owner.
                toast.error(errorMessage(e));
                setRoleChange(null);
              },
            },
          );
        }}
      >
        {roleChange && roleChange.user.id === me.id && roleChange.role === 'OPERATOR' ? (
          <p className="text-warning">You are changing your own role. You will lose Owner permissions.</p>
        ) : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={activeChange !== null}
        tone={activeChange?.active ? 'danger' : 'primary'}
        title={activeChange?.active ? 'Deactivate member?' : 'Reactivate member?'}
        message={
          activeChange?.active
            ? `${activeChange.displayName} can no longer sign in and their sessions end immediately. Their history and audit records are kept.`
            : `${activeChange?.displayName ?? 'This member'} can sign in again with their existing password.`
        }
        confirmLabel={activeChange?.active ? 'Deactivate' : 'Reactivate'}
        pending={setActive.isPending}
        onCancel={() => setActiveChange(null)}
        onConfirm={() => {
          if (!activeChange) return;
          setActive.mutate(
            { id: activeChange.id, active: !activeChange.active },
            {
              onSuccess: () => {
                toast.success(activeChange.active ? 'Member deactivated.' : 'Member reactivated.');
                setActiveChange(null);
              },
              onError: (e) => {
                toast.error(errorMessage(e));
                setActiveChange(null);
              },
            },
          );
        }}
      />
    </>
  );
}
