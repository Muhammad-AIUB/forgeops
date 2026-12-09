import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { apiError, mockApi, renderApp } from '../../test/utils';
import { baseHandlers, makeDashboard, makeMe } from '../../test/fixtures';

const signedOut = { 'GET /auth/me': apiError(401, 'UNAUTHENTICATED', 'Authentication required') };
const dashboard = {
  'GET /dashboard/summary': makeDashboard(),
  'GET /notifications/unread-count': { count: 0 },
  'GET /approvals': { items: [], page: 1, pageSize: 5, total: 0 },
};
const PASSWORD = 'correct horse battery';

async function fill(user: ReturnType<typeof userEvent.setup>, fields: { email?: string; name?: string; workspace?: string; password?: string; confirm?: string } = {}) {
  const { email = ' Ada@Example.test ', name = 'Ada Lovelace', workspace = '', password = PASSWORD, confirm = password } = fields;
  if (email) await user.type(await screen.findByLabelText(/^Email/), email);
  if (name) await user.type(screen.getByLabelText(/^Display name/), name);
  if (workspace) await user.type(screen.getByLabelText(/^Workspace name/), workspace);
  if (password) await user.type(screen.getByLabelText(/^Password/), password);
  if (confirm) await user.type(screen.getByLabelText(/^Confirm password/), confirm);
}

describe('SignupPage', () => {
  it('validates the form without calling the API', async () => {
    const mock = mockApi(signedOut);
    renderApp('/signup');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create account' }));
    expect(screen.getByText('Enter your email address.')).toBeInTheDocument();
    expect(screen.getByText('Enter your name.')).toBeInTheDocument();
    expect(screen.getByText('Choose a password.')).toBeInTheDocument();
    expect(screen.getByText('Enter the password again.')).toBeInTheDocument();

    await fill(user, { email: 'not-an-email', password: 'short', confirm: 'different' });
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(screen.getByText('Enter a valid email address.')).toBeInTheDocument();
    expect(screen.getByText('Password must be at least 12 characters')).toBeInTheDocument();
    expect(screen.getByText('Passwords do not match.')).toBeInTheDocument();
    expect(mock.callsTo('POST', '/auth/signup')).toHaveLength(0);
  });

  it('creates the account with a normalised email, signs in and opens the dashboard', async () => {
    const me = { ...makeMe('OWNER'), workspace: { id: 'w', name: 'Platform team' } };
    const mock = mockApi({ ...signedOut, ...dashboard, 'POST /auth/signup': me });
    const { router } = renderApp('/signup');
    const user = userEvent.setup();
    await fill(user, { workspace: 'Platform team' });
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    const [call] = mock.callsTo('POST', '/auth/signup');
    expect(call?.body).toEqual({ email: 'ada@example.test', displayName: 'Ada Lovelace', password: PASSWORD, workspaceName: 'Platform team' });
    expect(call?.headers['x-csrf-token']).toBe('test-csrf-token');
  });

  it('leaves the workspace name out when it is empty, so the server picks a default', async () => {
    const mock = mockApi({ ...signedOut, ...dashboard, 'POST /auth/signup': makeMe('OWNER') });
    renderApp('/signup');
    const user = userEvent.setup();
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(mock.callsTo('POST', '/auth/signup')).toHaveLength(1));
    expect(mock.callsTo('POST', '/auth/signup')[0]?.body).not.toHaveProperty('workspaceName');
  });

  it('submits once when the button is clicked repeatedly', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const mock = mockApi({
      ...signedOut,
      ...dashboard,
      'POST /auth/signup': async () => {
        await gate;
        return makeMe('OWNER');
      },
    });
    renderApp('/signup');
    const user = userEvent.setup();
    await fill(user);
    const button = screen.getByRole('button', { name: 'Create account' });
    await user.click(button);
    await user.click(button);
    expect(await screen.findByRole('button', { name: /Creating account/ })).toBeDisabled();
    release();
    await waitFor(() => expect(mock.callsTo('POST', '/auth/signup')).toHaveLength(1));
  });

  it('explains a taken email and offers sign-in with the email filled in', async () => {
    mockApi({ ...signedOut, 'POST /auth/signup': apiError(409, 'EMAIL_TAKEN', 'server text') });
    const { router } = renderApp('/signup');
    const user = userEvent.setup();
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText(/An account with this email already exists/)).toBeInTheDocument();
    expect(screen.queryByText('server text')).not.toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'Sign in instead' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(await screen.findByLabelText(/email/i)).toHaveValue('ada@example.test');
  });

  it('shows fixed messages for rate limiting and an unreachable service', async () => {
    for (const [error, message] of [
      [apiError(429, 'RATE_LIMITED', 'x'), 'Too many attempts. Wait a minute and try again.'],
      [apiError(503, 'SERVICE_UNAVAILABLE', 'ECONNREFUSED 10.0.0.5'), 'ForgeOps is temporarily unavailable. Try again in a moment.'],
    ] as const) {
      mockApi({ ...signedOut, 'POST /auth/signup': error });
      const { unmount } = renderApp('/signup');
      const user = userEvent.setup();
      await fill(user);
      await user.click(screen.getByRole('button', { name: 'Create account' }));
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
      unmount();
    }
  });

  it('shows server-side field errors next to the fields', async () => {
    mockApi({
      ...signedOut,
      'POST /auth/signup': apiError(400, 'VALIDATION_FAILED', 'Invalid request', [{ path: 'workspaceName', message: 'Too long' }]),
    });
    renderApp('/signup');
    const user = userEvent.setup();
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Too long')).toBeInTheDocument();
  });

  it('links back to sign-in and explains invitations', async () => {
    mockApi(signedOut);
    const { router } = renderApp('/signup');
    const user = userEvent.setup();
    expect(await screen.findByText(/Joining a team\? Open the invitation link/)).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'Sign in' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
  });

  it('sends a signed-in user to the dashboard', async () => {
    mockApi({ ...baseHandlers('OWNER'), 'GET /dashboard/summary': makeDashboard() });
    const { router } = renderApp('/signup');
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });
});
