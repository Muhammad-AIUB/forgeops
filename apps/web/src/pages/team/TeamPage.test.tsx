import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { InvitationDto, Page, UserDto } from '@forgeops/contracts';
import { apiError, mockApi, renderApp, reply } from '../../test/utils';
import { OWNER_ID, baseHandlers, makeMe } from '../../test/fixtures';

const TOKEN = 'S3cr3t_' + 'y'.repeat(30) + '-abcde'; // 43 base64url characters

function makeInvitation(overrides: Partial<InvitationDto> = {}): InvitationDto {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    email: 'pending@example.test',
    displayName: 'Pat Pending',
    role: 'OPERATOR',
    status: 'PENDING',
    blockedReason: null,
    invitedBy: { id: OWNER_ID, displayName: 'Olivia Owner' },
    createdAt: '2026-12-08T10:00:00.000Z',
    expiresAt: '2026-12-11T10:00:00.000Z',
    acceptedAt: null,
    revokedAt: null,
    ...overrides,
  };
}

const page = <T,>(items: T[]): Page<T> => ({ items, page: 1, pageSize: 10, total: items.length });
const owner = makeMe('OWNER');
const ownerAsMember: UserDto = { id: owner.id, email: owner.email, displayName: owner.displayName, role: 'OWNER', active: true, createdAt: owner.createdAt, lastLoginAt: owner.lastLoginAt };

const invitations = [
  makeInvitation(),
  makeInvitation({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'accepted@example.test', displayName: null, status: 'ACCEPTED', acceptedAt: '2026-12-08T12:00:00.000Z' }),
  makeInvitation({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', email: 'revoked@example.test', displayName: null, status: 'REVOKED', revokedAt: '2026-12-08T13:00:00.000Z' }),
  makeInvitation({ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', email: 'expired@example.test', displayName: null, role: 'OWNER', status: 'EXPIRED', expiresAt: '2026-12-01T10:00:00.000Z' }),
  makeInvitation({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', email: 'taken@example.test', displayName: null, blockedReason: 'EMAIL_TAKEN' }),
];

function ownerHandlers(extra: Record<string, unknown> = {}) {
  return {
    ...baseHandlers('OWNER'),
    'GET /members': page([ownerAsMember]),
    'GET /members/invitations': page(invitations),
    ...extra,
  };
}

const invitationsTable = () => screen.getByRole('table', { name: 'Invitations' });

describe('TeamPage invitations (ADR-026 §10)', () => {
  it('lists invitations with status, expiry and the EMAIL_TAKEN blocked reason; only pending ones can be revoked', async () => {
    const mock = mockApi(ownerHandlers());
    renderApp('/team');

    const table = await screen.findByRole('table', { name: 'Invitations' });
    await within(table).findByText('Pat Pending');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(5);
    for (const label of ['Pending', 'Accepted', 'Revoked', 'Expired']) expect(within(table).getAllByText(label).length).toBeGreaterThan(0);
    expect(within(table).getByText('pending@example.test')).toBeInTheDocument();
    expect(within(rows[3]!).getByText('Owner')).toBeInTheDocument();
    expect(within(rows[0]!).getByText(/2026/)).toBeInTheDocument();
    expect(within(rows[4]!).getByText(/Cannot be accepted: an account with this email already exists/)).toBeInTheDocument();
    expect(within(table).getAllByRole('button', { name: /Revoke invitation for/ }).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Revoke invitation for pending@example.test',
      'Revoke invitation for taken@example.test',
    ]);
    expect(mock.callsTo('GET', '/members/invitations')[0]?.query.get('pageSize')).toBe('10');
  });

  it('filters by status', async () => {
    const mock = mockApi(ownerHandlers({ 'GET /members/invitations': ({ query }: { query: URLSearchParams }) => (query.get('status') === 'EXPIRED' ? page([]) : page(invitations)) }));
    renderApp('/team');
    const user = userEvent.setup();
    await within(await screen.findByRole('table', { name: 'Invitations' })).findByText('Pat Pending');
    await user.selectOptions(screen.getByLabelText('Filter invitations by status'), 'EXPIRED');
    expect(await screen.findByText('No expired invitations')).toBeInTheDocument();
    expect(mock.callsTo('GET', '/members/invitations').at(-1)?.query.get('status')).toBe('EXPIRED');
  });

  it('shows the empty state with an invite action', async () => {
    mockApi(ownerHandlers({ 'GET /members/invitations': page([]) }));
    renderApp('/team');
    expect(await screen.findByText('No invitations yet')).toBeInTheDocument();
    await userEvent.setup().click(within(screen.getByRole('region', { name: 'Invitations' })).getByRole('button', { name: 'Invite member' }));
    expect(screen.getByRole('dialog', { name: 'Invite member' })).toBeInTheDocument();
  });

  it('shows an error state with retry when the list fails', async () => {
    let fail = true;
    mockApi(ownerHandlers({ 'GET /members/invitations': () => (fail ? apiError(503, 'UNAVAILABLE', 'Database unavailable') : page(invitations)) }));
    renderApp('/team');
    expect(await screen.findByText('Database unavailable')).toBeInTheDocument();
    fail = false;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    await within(await screen.findByRole('table', { name: 'Invitations' })).findByText('Pat Pending');
  });

  it('validates the form before calling the API', async () => {
    const mock = mockApi(ownerHandlers());
    renderApp('/team');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Invite member' }));
    const dialog = screen.getByRole('dialog', { name: 'Invite member' });
    await user.click(within(dialog).getByRole('button', { name: 'Create invitation' }));
    expect(within(dialog).getByText('Enter the email address to invite.')).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/Email/), 'not-an-email');
    await user.click(within(dialog).getByRole('button', { name: 'Create invitation' }));
    expect(within(dialog).getByText('Enter a valid email address.')).toBeInTheDocument();
    expect(mock.callsTo('POST', '/members/invitations')).toHaveLength(0);
  });

  it('creates an invitation, shows the link once, copies only on click, and forgets it on close', async () => {
    let created = false;
    const createdInvitation = makeInvitation({ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', email: 'new@example.test', displayName: 'Nia New', role: 'OWNER' });
    const mock = mockApi(
      ownerHandlers({
        'POST /members/invitations': () => {
          created = true;
          return reply(201, { invitation: createdInvitation, token: TOKEN });
        },
        'GET /members/invitations': () => page(created ? [createdInvitation, ...invitations] : invitations),
      }),
    );
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const { client } = renderApp('/team');
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    const readText = vi.spyOn(navigator.clipboard, 'readText');

    await user.click(await screen.findByRole('button', { name: 'Invite member' }));
    const dialog = screen.getByRole('dialog', { name: 'Invite member' });
    await user.type(within(dialog).getByLabelText(/Email/), ' New@Example.TEST ');
    await user.type(within(dialog).getByLabelText(/Display name/), 'Nia New');
    await user.selectOptions(within(dialog).getByLabelText(/Role/), 'OWNER');
    await user.click(within(dialog).getByRole('button', { name: 'Create invitation' }));

    const panel = await screen.findByRole('dialog', { name: 'Invitation created' });
    expect(mock.callsTo('POST', '/members/invitations')[0]?.body).toEqual({ email: 'new@example.test', role: 'OWNER', displayName: 'Nia New' });
    const link = within(panel).getByLabelText('Invitation link');
    expect(link).toHaveValue(`${window.location.origin}/invite#token=${TOKEN}`);
    expect(link).toHaveAttribute('readonly');
    expect(link).toHaveAttribute('autocomplete', 'off');
    expect(link).toHaveAttribute('spellcheck', 'false');
    expect(within(panel).getByText('This link is shown only once')).toBeInTheDocument();
    expect(within(panel).getByText(/Expires .*2026/)).toBeInTheDocument();
    expect(writeText).not.toHaveBeenCalled();

    await user.click(within(panel).getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/invite#token=${TOKEN}`);
    const toast = await screen.findByText('Link copied');
    expect(toast.closest('[role="region"]')?.textContent).not.toContain(TOKEN);
    expect(readText).not.toHaveBeenCalled();

    // The new invitation shows up in the list.
    await within(invitationsTable()).findByText('Nia New');

    // Token never reaches the query or mutation cache, storage or the console.
    expect(JSON.stringify(client.getQueryCache().getAll().map((q) => [q.queryKey, q.state.data]))).not.toContain(TOKEN);
    expect(JSON.stringify(client.getMutationCache().getAll().map((m) => [m.state.variables, m.state.data]))).not.toContain(TOKEN);
    expect(setItem).not.toHaveBeenCalled();
    for (const spy of consoleSpies) for (const args of spy.mock.calls) expect(JSON.stringify(args)).not.toContain(TOKEN);

    await user.click(within(panel).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(TOKEN);

    // Reopening shows an empty form, not the old link.
    await user.click(screen.getByRole('button', { name: 'Invite member' }));
    expect(screen.getByRole('dialog', { name: 'Invite member' })).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it('shows EMAIL_TAKEN on the email field and INVITATION_LIMIT as a form error', async () => {
    let response = apiError(409, 'EMAIL_TAKEN', 'A member with this email already exists.');
    mockApi(ownerHandlers({ 'POST /members/invitations': () => response }));
    renderApp('/team');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Invite member' }));
    const dialog = screen.getByRole('dialog', { name: 'Invite member' });
    await user.type(within(dialog).getByLabelText(/Email/), 'taken@example.test');
    await user.click(within(dialog).getByRole('button', { name: 'Create invitation' }));
    // The account may belong to another workspace (ADR-027): the text covers both cases and never tells the Owner
    // only to "reactivate" someone who is not on their Team page.
    const message = await within(dialog).findByText(/An account with this email already exists/);
    expect(message).toHaveTextContent(/deactivated member of this workspace, reactivate it on the Team page/);
    expect(message).toHaveTextContent(/belongs to another workspace cannot be invited/);
    expect(within(dialog).getByLabelText(/Email/)).toHaveAttribute('aria-invalid', 'true');

    response = apiError(409, 'INVITATION_LIMIT', 'There are already 50 pending invitations. Revoke one before inviting again.');
    await user.click(within(dialog).getByRole('button', { name: 'Create invitation' }));
    expect(await within(dialog).findByText(/There are already 50 pending invitations/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Create invitation' })).toBeEnabled();
  });

  it('revokes a pending invitation after confirmation, and not on cancel', async () => {
    const mock = mockApi(ownerHandlers({ [`POST /members/invitations/${invitations[0]!.id}/revoke`]: makeInvitation({ status: 'REVOKED', revokedAt: '2026-12-09T00:00:00.000Z' }) }));
    renderApp('/team');
    const user = userEvent.setup();
    await within(await screen.findByRole('table', { name: 'Invitations' })).findByText('Pat Pending');

    await user.click(screen.getByRole('button', { name: 'Revoke invitation for pending@example.test' }));
    let confirm = screen.getByRole('alertdialog', { name: 'Revoke invitation?' });
    expect(within(confirm).getByText(/pending@example.test stops working immediately/)).toBeInTheDocument();
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(mock.callsTo('POST', `/members/invitations/${invitations[0]!.id}/revoke`)).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Revoke invitation for pending@example.test' }));
    confirm = screen.getByRole('alertdialog', { name: 'Revoke invitation?' });
    await user.click(within(confirm).getByRole('button', { name: 'Revoke invitation' }));
    expect(await screen.findByText('Invitation revoked.')).toBeInTheDocument();
    expect(mock.callsTo('POST', `/members/invitations/${invitations[0]!.id}/revoke`)).toHaveLength(1);
    await waitFor(() => expect(mock.callsTo('GET', '/members/invitations').length).toBeGreaterThan(1));
  });

  it('reports a revoke conflict and refreshes the list', async () => {
    const mock = mockApi(
      ownerHandlers({ [`POST /members/invitations/${invitations[0]!.id}/revoke`]: apiError(409, 'INVITATION_NOT_PENDING', 'Only a pending invitation can be revoked.') }),
    );
    renderApp('/team');
    const user = userEvent.setup();
    await within(await screen.findByRole('table', { name: 'Invitations' })).findByText('Pat Pending');
    await user.click(screen.getByRole('button', { name: 'Revoke invitation for pending@example.test' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Revoke invitation' }));
    expect(await screen.findByText(/already accepted or has expired, so it cannot be revoked/)).toBeInTheDocument();
    await waitFor(() => expect(mock.callsTo('GET', '/members/invitations').length).toBeGreaterThan(1));
  });

  it('keeps direct member creation as a secondary action', async () => {
    mockApi(ownerHandlers());
    renderApp('/team');
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Add member directly' }));
    expect(screen.getByRole('dialog', { name: 'Add member directly' })).toBeInTheDocument();
  });

  it('RBAC: an Operator (no member:manage) sees no invitation UI and makes no invitation request', async () => {
    const mock = mockApi({ ...baseHandlers('OPERATOR'), 'GET /members/invitations': page(invitations) });
    renderApp('/team');
    expect(await screen.findByText('You do not have access to this page')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Invite member' })).not.toBeInTheDocument();
    expect(mock.callsTo('GET', '/members/invitations')).toHaveLength(0);
    expect(mock.callsTo('GET', '/members')).toHaveLength(0);
  });
});
