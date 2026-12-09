import { useState } from 'react';
import { MailPlus } from 'lucide-react';
import { INVITATION_STATUSES, type InvitationDto, type InvitationStatus } from '@forgeops/contracts';
import { useInvitations, useRevokeInvitation } from '../../api/queries';
import { errorMessage } from '../../lib/api';
import { formatDateTime, formatRelative } from '../../lib/format';
import { Badge, type Tone } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import { ConfirmDialog } from '../../components/ui/Dialog';
import { Select } from '../../components/ui/Form';
import { Pagination } from '../../components/ui/Pagination';
import { Panel } from '../../components/ui/Panel';
import { EmptyState, ErrorState } from '../../components/ui/States';
import { DataTable, type Column } from '../../components/ui/Table';
import { useToast } from '../../components/ui/Toast';
import { ROLE_LABEL } from './InviteMemberDialog';

const PAGE_SIZE = 10;

const STATUS_LABEL: Record<InvitationStatus, string> = {
  PENDING: 'Pending',
  ACCEPTED: 'Accepted',
  REVOKED: 'Revoked',
  EXPIRED: 'Expired',
};
const STATUS_TONE: Record<InvitationStatus, Tone> = {
  PENDING: 'info',
  ACCEPTED: 'success',
  REVOKED: 'neutral',
  EXPIRED: 'warning',
};

function isStatus(value: string): value is InvitationStatus {
  return (INVITATION_STATUSES as readonly string[]).includes(value);
}

/** Invitations of the workspace (ADR-026 §10): status, expiry, blocked reason, revoke. Shown only to member:manage. */
export function InvitationsPanel({ onInvite }: { onInvite: () => void }) {
  const [status, setStatus] = useState<InvitationStatus | ''>('');
  const [page, setPage] = useState(1);
  const query = useInvitations({ page, pageSize: PAGE_SIZE, status: status || undefined });
  const revoke = useRevokeInvitation();
  const toast = useToast();
  const [toRevoke, setToRevoke] = useState<InvitationDto | null>(null);

  const columns: Column<InvitationDto>[] = [
    {
      key: 'invitee',
      header: 'Invitee',
      cell: (i) => (
        <div className="min-w-0">
          <span className="font-medium">{i.displayName ?? i.email}</span>
          {i.displayName ? <div className="truncate text-xs text-subtle">{i.email}</div> : null}
        </div>
      ),
    },
    { key: 'role', header: 'Role', cell: (i) => <span className="text-muted">{ROLE_LABEL[i.role]}</span> },
    {
      key: 'status',
      header: 'Status',
      cell: (i) => (
        <div className="flex flex-col items-start gap-1">
          <Badge tone={STATUS_TONE[i.status]}>{STATUS_LABEL[i.status]}</Badge>
          {i.blockedReason === 'EMAIL_TAKEN' ? (
            <span className="max-w-56 text-xs text-warning">Cannot be accepted: an account with this email already exists. Revoke it.</span>
          ) : null}
        </div>
      ),
    },
    {
      key: 'expires',
      header: 'Expires',
      cell: (i) => (
        <span className={i.status === 'PENDING' ? 'text-fg' : 'text-muted'} title={formatDateTime(i.expiresAt)}>
          {formatDateTime(i.expiresAt)}
        </span>
      ),
    },
    {
      key: 'invitedBy',
      header: 'Invited',
      hideBelow: 'md',
      cell: (i) => (
        <span className="text-muted">
          {formatRelative(i.createdAt)} by {i.invitedBy.displayName}
        </span>
      ),
    },
    {
      key: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      cell: (i) =>
        i.status === 'PENDING' ? (
          <Button size="sm" variant="danger-ghost" aria-label={`Revoke invitation for ${i.email}`} onClick={() => setToRevoke(i)}>
            Revoke
          </Button>
        ) : null,
    },
  ];

  return (
    <Panel
      id="invitations"
      className="mt-6"
      flush
      title="Invitations"
      description="Single-use sign-up links. A link is shown only once, when it is created."
      actions={
        <Select
          aria-label="Filter invitations by status"
          className="w-36"
          value={status}
          onChange={(e) => {
            setStatus(isStatus(e.target.value) ? e.target.value : '');
            setPage(1);
          }}
        >
          <option value="">All statuses</option>
          {INVITATION_STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </Select>
      }
    >
      {query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />
      ) : (
        <>
          <DataTable
            caption="Invitations"
            columns={columns}
            rows={query.data?.items}
            rowKey={(i) => i.id}
            loading={query.isPending}
            skeletonRows={3}
            empty={
              status ? (
                <EmptyState icon={<MailPlus size={22} />} title={`No ${STATUS_LABEL[status].toLowerCase()} invitations`} />
              ) : (
                <EmptyState
                  icon={<MailPlus size={22} />}
                  title="No invitations yet"
                  description="Invite a member to create a sign-up link they can use to choose their own password."
                  action={
                    <Button variant="primary" onClick={onInvite}>
                      Invite member
                    </Button>
                  }
                />
              )
            }
          />
          {query.data && query.data.total > PAGE_SIZE ? (
            <div className="border-t border-border">
              <Pagination page={page} pageSize={PAGE_SIZE} total={query.data.total} onPageChange={setPage} />
            </div>
          ) : null}
        </>
      )}

      <ConfirmDialog
        open={toRevoke !== null}
        title="Revoke invitation?"
        message={
          toRevoke
            ? `The invitation link for ${toRevoke.email} stops working immediately. This cannot be undone; to invite them again, create a new invitation.`
            : ''
        }
        confirmLabel="Revoke invitation"
        pending={revoke.isPending}
        onCancel={() => setToRevoke(null)}
        onConfirm={() => {
          if (!toRevoke || revoke.isPending) return;
          revoke.mutate(toRevoke.id, {
            onSuccess: () => toast.success('Invitation revoked.'),
            onError: (e) => toast.error(errorMessage(e)),
            onSettled: () => setToRevoke(null),
          });
        }}
      />
    </Panel>
  );
}
