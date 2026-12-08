import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { InvitationPreviewDto } from '@forgeops/contracts';
import { apiError, mockApi, renderApp, reply } from '../../test/utils';
import { forgetInviteToken } from '../../lib/invite-token';

const TOKEN = 'Tok3n_' + 'x'.repeat(30) + '-abcdef'; // 43 base64url characters
const PASSWORD = 'a-long-new-password';
const preview: InvitationPreviewDto = {
  email: 'new.user@example.test',
  displayName: 'New User',
  role: 'OPERATOR',
  expiresAt: '2026-12-12T10:00:00.000Z',
};
const signedOut = { 'GET /auth/me': apiError(401, 'UNAUTHENTICATED', 'Authentication required') };
const invalid = apiError(400, 'INVITATION_INVALID', 'This invitation link is invalid or has expired. Ask your workspace Owner for a new one.');

/** Opens /invite the way a browser does: the full URL, fragment included, is in the address bar first. */
function openInviteLink(fragment = `#token=${TOKEN}`) {
  window.history.replaceState(null, '', `/invite${fragment}`);
  return renderApp('/invite');
}

async function fillForm(user: ReturnType<typeof userEvent.setup>, password = PASSWORD, confirm = password) {
  await user.type(screen.getByLabelText(/^Password/), password);
  await user.type(screen.getByLabelText(/Confirm password/), confirm);
}

describe('AcceptInvitationPage (/invite)', () => {
  beforeEach(() => {
    expect(TOKEN).toHaveLength(43);
    forgetInviteToken();
  });
  afterEach(() => {
    forgetInviteToken();
    window.history.replaceState(null, '', '/');
  });

  it('removes the token from the address bar before the preview request and sends it only in the POST body', async () => {
    let hrefAtPreview = '';
    const mock = mockApi({
      'POST /auth/invitations/preview': () => {
        hrefAtPreview = window.location.href;
        return preview;
      },
    });
    openInviteLink();

    expect(await screen.findByRole('heading', { name: 'Accept your invitation' })).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    expect(hrefAtPreview).toMatch(/\/invite$/);
    const [call] = mock.callsTo('POST', '/auth/invitations/preview');
    expect(call?.body).toEqual({ token: TOKEN });
    expect(call?.headers['x-csrf-token']).toBe('test-csrf-token');
    for (const c of mock.calls) expect(c.path + c.query.toString()).not.toContain(TOKEN);
    // A public page: it does not load the session.
    expect(mock.callsTo('GET', '/auth/me')).toHaveLength(0);
    expect(mock.callsTo('POST', '/auth/invitations/preview')).toHaveLength(1);
  });

  it('shows the invited email, display name and role, with the email read-only', async () => {
    mockApi({ 'POST /auth/invitations/preview': preview });
    openInviteLink();

    const email = await screen.findByLabelText(/Email/);
    expect(email).toHaveValue('new.user@example.test');
    expect(email).toHaveAttribute('readonly');
    expect(email).toHaveAttribute('autocomplete', 'username');
    expect(screen.getByLabelText(/Display name/)).toHaveValue('New User');
    expect(screen.getByText('Operator')).toBeInTheDocument();
    expect(screen.getByLabelText(/^Password/)).toHaveAttribute('autocomplete', 'new-password');
    expect(screen.getByLabelText(/Confirm password/)).toHaveAttribute('autocomplete', 'new-password');
    expect(document.title).toBe('Accept invitation · ForgeOps');
  });

  it('shows the invalid-link state without calling the API when there is no token or it is malformed', async () => {
    const mock = mockApi({});
    openInviteLink('');
    expect(await screen.findByRole('heading', { name: 'Invitation link not valid' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to sign in' })).toHaveAttribute('href', '/login');
    expect(mock.calls).toHaveLength(0);
  });

  it('treats a malformed token as invalid and still clears the fragment', async () => {
    const mock = mockApi({});
    openInviteLink('#token=not-a-real-token');
    expect(await screen.findByRole('heading', { name: 'Invitation link not valid' })).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    expect(mock.calls).toHaveLength(0);
  });

  it.each([
    ['unknown, expired, revoked or used (one generic answer)', invalid, 'Invitation link not valid'],
    ['EMAIL_TAKEN', apiError(409, 'EMAIL_TAKEN', 'An account with this email already exists.'), 'You already have an account'],
    ['rate limited', apiError(429, 'RATE_LIMITED', 'Too many requests. Try again later.'), 'Too many attempts'],
  ])('preview: %s', async (_label, response, heading) => {
    mockApi({ 'POST /auth/invitations/preview': response });
    openInviteLink();
    const h = await screen.findByRole('heading', { name: heading });
    await waitFor(() => expect(h).toHaveFocus());
    expect(screen.queryByLabelText(/^Password/)).not.toBeInTheDocument();
  });

  it('preview: EMAIL_TAKEN links to sign in', async () => {
    mockApi({ 'POST /auth/invitations/preview': apiError(409, 'EMAIL_TAKEN', 'taken') });
    openInviteLink();
    await screen.findByRole('heading', { name: 'You already have an account' });
    expect(screen.getByText(/An account with this email already exists/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to sign in' })).toHaveAttribute('href', '/login');
  });

  it('preview: a network error offers a retry', async () => {
    let fail = true;
    mockApi({
      'POST /auth/invitations/preview': () => {
        if (fail) return Response.error();
        return preview;
      },
    });
    openInviteLink();
    expect(await screen.findByText(/Could not reach ForgeOps/)).toBeInTheDocument();
    fail = false;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Accept your invitation' })).toBeInTheDocument();
  });

  it('validates name, password policy and confirmation before calling accept', async () => {
    const mock = mockApi({ 'POST /auth/invitations/preview': preview });
    openInviteLink();
    const user = userEvent.setup();
    const name = await screen.findByLabelText(/Display name/);
    await user.clear(name);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(screen.getByText('Enter your name.')).toBeInTheDocument();
    expect(screen.getByText('Choose a password.')).toBeInTheDocument();
    expect(screen.getByText('Enter the password again.')).toBeInTheDocument();

    await user.type(name, 'New User');
    await fillForm(user, 'too-short', 'different');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(screen.getByText('Password must be at least 12 characters')).toBeInTheDocument();
    expect(screen.getByText('Passwords do not match.')).toBeInTheDocument();
    expect(mock.callsTo('POST', '/auth/invitations/accept')).toHaveLength(0);
  });

  it('accepts once, even on a double click, then sends the user to sign in without creating a session', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const mock = mockApi({
      ...signedOut,
      'POST /auth/invitations/preview': preview,
      'POST /auth/invitations/accept': async () => {
        await gate;
        return reply(201, { email: preview.email });
      },
    });
    const { router } = openInviteLink();
    const user = userEvent.setup();
    await screen.findByLabelText(/Display name/);
    await fillForm(user);
    const submit = screen.getByRole('button', { name: 'Create account' });
    await user.dblClick(submit);
    await user.click(submit);
    release();

    expect(await screen.findByRole('heading', { name: 'Your account is ready' })).toBeInTheDocument();
    const accepts = mock.callsTo('POST', '/auth/invitations/accept');
    expect(accepts).toHaveLength(1);
    expect(accepts[0]?.body).toEqual({ token: TOKEN, displayName: 'New User', password: PASSWORD });
    expect(screen.getByText(preview.email)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Continue to sign in' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    // Email handed over through router state, not the URL; the user still has to sign in.
    expect(router.state.location.search).toBe('');
    expect(await screen.findByLabelText(/Email/)).toHaveValue(preview.email);
    expect(screen.getByLabelText(/Password/)).toHaveValue('');
    expect(mock.callsTo('POST', '/auth/login')).toHaveLength(0);
  });

  it.each([
    ['used, revoked or expired meanwhile', invalid, 'Invitation link not valid'],
    ['EMAIL_TAKEN', apiError(409, 'EMAIL_TAKEN', 'An account with this email already exists.'), 'You already have an account'],
    ['outcome unknown', apiError(503, 'INVITATION_OUTCOME_UNKNOWN', 'unknown'), 'Your account may have been created'],
  ])('accept: %s', async (_label, response, heading) => {
    mockApi({ 'POST /auth/invitations/preview': preview, 'POST /auth/invitations/accept': response });
    openInviteLink();
    const user = userEvent.setup();
    await screen.findByLabelText(/Display name/);
    await fillForm(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Password/)).not.toBeInTheDocument();
  });

  it.each([
    ['busy (safe to retry)', apiError(503, 'INVITATION_BUSY', 'The invitation could not be processed right now. Try again in a moment.'), /could not be processed right now/],
    ['rate limited', apiError(429, 'RATE_LIMITED', 'Too many requests.'), /Too many attempts with this invitation/],
    ['server validation', apiError(400, 'VALIDATION_FAILED', 'The request is invalid.', [{ path: 'password', message: 'Password must be at least 12 characters' }]), /Password must be at least 12 characters/],
  ])('accept: %s keeps the form and allows another attempt', async (_label, response, message) => {
    const mock = mockApi({ 'POST /auth/invitations/preview': preview, 'POST /auth/invitations/accept': response });
    openInviteLink();
    const user = userEvent.setup();
    await screen.findByLabelText(/Display name/);
    await fillForm(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create account' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(mock.callsTo('POST', '/auth/invitations/accept')).toHaveLength(2));
  });

  it('accept: a temporary database failure shows a fixed message, never the server text', async () => {
    mockApi({
      'POST /auth/invitations/preview': preview,
      'POST /auth/invitations/accept': apiError(503, 'DATABASE_UNAVAILABLE', 'connect ECONNREFUSED 10.0.0.5:5432'),
    });
    openInviteLink();
    const user = userEvent.setup();
    await screen.findByLabelText(/Display name/);
    await fillForm(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText(/Nothing was changed. Try again in a moment/)).toBeInTheDocument();
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/^Password/)).toHaveValue(PASSWORD);
  });

  it('preview: rate limiting shows its own state with a retry', async () => {
    let calls = 0;
    mockApi({ 'POST /auth/invitations/preview': () => (++calls === 1 ? apiError(429, 'RATE_LIMITED', 'Too many requests.') : preview) });
    openInviteLink();
    expect(await screen.findByRole('heading', { name: 'Too many attempts' })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Accept your invitation' })).toBeInTheDocument();
  });

  it('toggles the visibility of the password and its confirmation independently', async () => {
    mockApi({ 'POST /auth/invitations/preview': preview });
    openInviteLink();
    const user = userEvent.setup();
    await screen.findByLabelText(/Display name/);
    await fillForm(user);
    const password = screen.getByLabelText(/^Password/);
    const confirm = screen.getByLabelText(/Confirm password/);
    await user.click(screen.getByRole('button', { name: 'Show password' }));
    expect(password).toHaveAttribute('type', 'text');
    expect(confirm).toHaveAttribute('type', 'password');
    await user.click(screen.getByRole('button', { name: 'Show password confirmation' }));
    expect(confirm).toHaveAttribute('type', 'text');
    expect(confirm).toHaveValue(PASSWORD);
    // The toggles are plain buttons: they never submit the form.
    expect(screen.getByRole('heading', { name: 'Accept your invitation' })).toBeInTheDocument();
  });

  it('never writes the token to storage, the query cache, the title or the console', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    mockApi({ ...signedOut, 'POST /auth/invitations/preview': preview, 'POST /auth/invitations/accept': reply(201, { email: preview.email }) });
    const { client } = openInviteLink();
    const user = userEvent.setup();
    await screen.findByLabelText(/Display name/);
    await fillForm(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    await screen.findByRole('heading', { name: 'Your account is ready' });

    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain(TOKEN);
    expect(document.title).not.toContain(TOKEN);
    expect(window.location.href).not.toContain(TOKEN);
    expect(JSON.stringify(client.getQueryCache().getAll().map((q) => [q.queryKey, q.state.data]))).not.toContain(TOKEN);
    expect(JSON.stringify(client.getMutationCache().getAll().map((m) => [m.state.variables, m.state.data]))).not.toContain(TOKEN);
    expect(document.body.innerHTML).not.toContain(TOKEN);
    for (const spy of consoleSpies) {
      for (const args of spy.mock.calls) expect(JSON.stringify(args)).not.toContain(TOKEN);
    }
  });
});
