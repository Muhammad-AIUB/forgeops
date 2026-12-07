import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { apiError, mockApi, renderApp } from '../../test/utils';
import { makeDashboard, makeMe } from '../../test/fixtures';

const signedOut = { 'GET /auth/me': apiError(401, 'UNAUTHENTICATED', 'Authentication required') };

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
    await user.type(screen.getByLabelText(/password/i), 'secret');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.getByText('Enter a valid email address.')).toBeInTheDocument();
  });

  it('toggles password visibility without changing the typed value', async () => {
    mockApi(signedOut);
    renderApp('/login');
    const user = userEvent.setup();
    const password = await screen.findByLabelText(/password/i);
    await user.type(password, 'secret-value');
    expect(password).toHaveAttribute('type', 'password');

    await user.click(screen.getByRole('button', { name: 'Show' }));
    expect(password).toHaveAttribute('type', 'text');
    expect(password).toHaveValue('secret-value');

    await user.click(screen.getByRole('button', { name: 'Hide' }));
    expect(password).toHaveAttribute('type', 'password');
  });

  it('shows a generic error on bad credentials and clears the password', async () => {
    const mock = mockApi({ ...signedOut, 'POST /auth/login': apiError(401, 'INVALID_CREDENTIALS', 'Unknown user owner@example.test') });
    renderApp('/login');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/email/i), 'owner@example.test');
    await user.type(screen.getByLabelText(/password/i), 'wrong-password');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByText('Invalid email or password.')).toBeInTheDocument();
    // The server message is not echoed and the password field is emptied.
    expect(screen.queryByText(/Unknown user/)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/password/i)).toHaveValue('');
    expect(screen.getByLabelText(/password/i)).toHaveAttribute('type', 'password');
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
    await user.type(screen.getByLabelText(/password/i), 'correct horse battery');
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
    await user.type(screen.getByLabelText(/password/i), 'correct horse battery');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });
});
