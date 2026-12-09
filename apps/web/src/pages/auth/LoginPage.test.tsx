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
/** The password input; "Show password" (the toggle) also matches /password/i. */
const passwordInput = () => screen.getByLabelText(/^Password/);

async function submitLogin(user: ReturnType<typeof userEvent.setup>, email = 'owner@example.test', password = 'correct horse battery') {
  await user.type(await screen.findByLabelText(/email/i), email);
  await user.type(passwordInput(), password);
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('LoginPage', () => {
  it('validates required fields without calling the API', async () => {
    const mock = mockApi(signedOut);
    renderApp('/login');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Sign in' }));
    expect(screen.getByText('Enter your email address.')).toBeInTheDocument();
    expect(screen.getByText('Enter your password.')).toBeInTheDocument();
    expect(mock.callsTo('POST', '/auth/login')).toHaveLength(0);
  });

  it('rejects an invalid email format', async () => {
    mockApi(signedOut);
    renderApp('/login');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/email/i), 'not-an-email');
    await user.type(passwordInput(), 'secret');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.getByText('Enter a valid email address.')).toBeInTheDocument();
  });

  it('toggles password visibility without changing the typed value', async () => {
    mockApi(signedOut);
    renderApp('/login');
    const user = userEvent.setup();
    const password = await screen.findByLabelText(/^Password/);
    await user.type(password, 'secret-value');
    expect(password).toHaveAttribute('type', 'password');

    await user.click(screen.getByRole('button', { name: 'Show password' }));
    expect(password).toHaveAttribute('type', 'text');
    expect(password).toHaveValue('secret-value');

    await user.click(screen.getByRole('button', { name: 'Hide password' }));
    expect(password).toHaveAttribute('type', 'password');
  });

  it('shows a generic error on bad credentials and clears the password', async () => {
    const mock = mockApi({ ...signedOut, 'POST /auth/login': apiError(401, 'INVALID_CREDENTIALS', 'Unknown user owner@example.test') });
    renderApp('/login');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/email/i), 'owner@example.test');
    await user.type(passwordInput(), 'wrong-password');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByText('Invalid email or password.')).toBeInTheDocument();
    // The server message is not echoed and the password field is emptied.
    expect(screen.queryByText(/Unknown user/)).not.toBeInTheDocument();
    expect(passwordInput()).toHaveValue('');
    expect(passwordInput()).toHaveAttribute('type', 'password');
    expect(mock.callsTo('POST', '/auth/login')[0]?.headers['x-csrf-token']).toBe('test-csrf-token');
  });

  it('disables submit while signing in, then follows ?next=', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    mockApi({
      ...signedOut,
      'POST /auth/login': async () => {
        await gate;
        return makeMe('OWNER');
      },
      'GET /dashboard/summary': makeDashboard(),
      'GET /notifications/unread-count': { count: 0 },
      'GET /approvals': { items: [], page: 1, pageSize: 5, total: 0 },
      'GET /executions': { items: [], page: 1, pageSize: 25, total: 0 },
      'GET /workflows': { items: [], page: 1, pageSize: 100, total: 0 },
    });
    const { router } = renderApp('/login?next=%2Fexecutions');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/email/i), 'owner@example.test');
    await user.type(passwordInput(), 'correct horse battery');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    const button = await screen.findByRole('button', { name: /signing in/i });
    expect(button).toBeDisabled();
    release();
    await waitFor(() => expect(router.state.location.pathname).toBe('/executions'));
  });

  it('ignores an external ?next= target', async () => {
    mockApi({
      ...signedOut,
      'POST /auth/login': makeMe('OWNER'),
      'GET /dashboard/summary': makeDashboard(),
      'GET /notifications/unread-count': { count: 0 },
      'GET /approvals': { items: [], page: 1, pageSize: 5, total: 0 },
    });
    const { router } = renderApp('/login?next=%2F%2Fevil.example');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/email/i), 'owner@example.test');
    await user.type(passwordInput(), 'correct horse battery');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });

  it('submits once when the button is clicked repeatedly', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const mock = mockApi({
      ...signedOut,
      ...dashboard,
      'POST /auth/login': async () => {
        await gate;
        return makeMe('OWNER');
      },
    });
    const { router } = renderApp('/login');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/email/i), 'owner@example.test');
    await user.type(passwordInput(), 'correct horse battery');
    const button = screen.getByRole('button', { name: 'Sign in' });
    await user.click(button);
    await user.click(button);
    await user.keyboard('{Enter}');
    release();
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(mock.callsTo('POST', '/auth/login')).toHaveLength(1);
  });

  it('sends the normalised email and the CSRF header', async () => {
    const mock = mockApi({ ...signedOut, ...dashboard, 'POST /auth/login': makeMe('OWNER') });
    renderApp('/login');
    const user = userEvent.setup();
    await submitLogin(user, '  Owner@Example.TEST ');
    await waitFor(() => expect(mock.callsTo('POST', '/auth/login')).toHaveLength(1));
    const [call] = mock.callsTo('POST', '/auth/login');
    expect(call?.body).toEqual({ email: 'owner@example.test', password: 'correct horse battery' });
    expect(call?.headers['x-csrf-token']).toBe('test-csrf-token');
  });

  it('shows the same generic error for a deactivated account', async () => {
    mockApi({ ...signedOut, 'POST /auth/login': apiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password') });
    renderApp('/login');
    await submitLogin(userEvent.setup(), 'gone@example.test');
    expect(await screen.findByText('Invalid email or password.')).toBeInTheDocument();
    expect(screen.queryByText(/deactivated|inactive/i)).not.toBeInTheDocument();
  });

  it('explains rate limiting and keeps the user on the page', async () => {
    const { router } = (mockApi({ ...signedOut, 'POST /auth/login': apiError(429, 'RATE_LIMITED', 'ThrottlerException: Too Many Requests') }), renderApp('/login'));
    await submitLogin(userEvent.setup());
    expect(await screen.findByText('Too many sign-in attempts. Wait a minute and try again.')).toBeInTheDocument();
    expect(screen.queryByText(/ThrottlerException/)).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/login');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled();
  });

  it('retries once with a fresh CSRF token, then explains a persistent CSRF failure', async () => {
    const mock = mockApi({ ...signedOut, 'POST /auth/login': apiError(403, 'CSRF_INVALID', 'Missing or invalid CSRF token') });
    renderApp('/login');
    await submitLogin(userEvent.setup());
    expect(await screen.findByText('Your session security check failed. Reload the page and try again.')).toBeInTheDocument();
    expect(mock.callsTo('POST', '/auth/login')).toHaveLength(2);
  });

  it('shows a neutral message when the service is unavailable or unreachable', async () => {
    mockApi({ ...signedOut, 'POST /auth/login': apiError(503, 'DATABASE_UNAVAILABLE', 'connect ECONNREFUSED 10.0.0.5:5432') });
    renderApp('/login');
    await submitLogin(userEvent.setup());
    expect(await screen.findByText('ForgeOps is temporarily unavailable. Try again in a moment.')).toBeInTheDocument();
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });

  it('rejects next= targets with control characters, backslashes or auth pages', async () => {
    for (const next of ['/%09/evil.example', '/%5Cevil.example', '/invite', '/signup', '/login?next=/x', 'https://evil.example/']) {
      mockApi({ ...signedOut, ...dashboard, 'POST /auth/login': makeMe('OWNER') });
      const { router, unmount } = renderApp(`/login?next=${encodeURIComponent(decodeURIComponent(next))}`);
      await submitLogin(userEvent.setup());
      await waitFor(() => expect(router.state.location.pathname).toBe('/'));
      unmount();
    }
  });

  it('redirects an already signed-in user to the intended destination', async () => {
    mockApi({ ...baseHandlers('OWNER'), 'GET /executions': { items: [], page: 1, pageSize: 25, total: 0 }, 'GET /workflows': { items: [], page: 1, pageSize: 100, total: 0 } });
    const { router } = renderApp('/login?next=%2Fexecutions');
    await waitFor(() => expect(router.state.location.pathname).toBe('/executions'));
  });

  it('tells the user their session ended when a request returns 401, and returns them after sign-in', async () => {
    let signedIn = true;
    mockApi({
      'GET /auth/me': () => (signedIn ? makeMe('OWNER') : apiError(401, 'UNAUTHENTICATED', 'Authentication required')),
      'GET /notifications/unread-count': { count: 0 },
      'GET /approvals': { items: [], page: 1, pageSize: 5, total: 0 },
      'GET /workflows': { items: [], page: 1, pageSize: 100, total: 0 },
      'GET /executions': () => {
        if (!signedIn) return { items: [], page: 1, pageSize: 25, total: 0 };
        signedIn = false;
        return apiError(401, 'UNAUTHENTICATED', 'Authentication required');
      },
      'POST /auth/login': () => {
        signedIn = true;
        return makeMe('OWNER');
      },
    });
    const { router } = renderApp('/executions');
    expect(await screen.findByText('Your session has ended. Sign in again to continue.')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/login');
    expect(router.state.location.search).toBe(`?next=${encodeURIComponent('/executions')}`);

    await submitLogin(userEvent.setup());
    await waitFor(() => expect(router.state.location.pathname).toBe('/executions'));
  });

  it('confirms sign-out on the sign-in page', async () => {
    mockApi({ ...baseHandlers('OWNER'), 'GET /dashboard/summary': makeDashboard(), 'POST /auth/logout': undefined });
    const { router } = renderApp('/');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /user menu for olivia owner/i }));
    await user.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(await screen.findByText('You have signed out.')).toBeInTheDocument();
  });

  it('links to self-service sign-up and explains that invited members use their invitation link', async () => {
    mockApi(signedOut);
    const { router } = renderApp('/login');
    const user = userEvent.setup();
    await screen.findByRole('button', { name: 'Sign in' });
    expect(screen.getByText(/Joining a team\? Open the invitation link/)).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'Create an account' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/signup'));
    expect(await screen.findByRole('heading', { name: 'Create your account' })).toBeInTheDocument();
  });
});
