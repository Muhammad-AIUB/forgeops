import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { apiError, mockApi, renderApp } from '../../test/utils';
import { baseHandlers, makeDashboard } from '../../test/fixtures';

describe('permission-aware navigation', () => {
  it('hides Team and Audit Logs from an Operator', async () => {
    mockApi({ ...baseHandlers('OPERATOR'), 'GET /dashboard/summary': makeDashboard() });
    renderApp('/');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(within(nav).getByRole('link', { name: /Workflows/ })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: /Approvals/ })).toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: /Team/ })).not.toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: /Audit Logs/ })).not.toBeInTheDocument();
  });

  it('shows Team and Audit Logs to an Owner, with the pending approvals badge', async () => {
    mockApi({
      ...baseHandlers('OWNER'),
      'GET /dashboard/summary': makeDashboard(),
      'GET /approvals': { items: [], page: 1, pageSize: 1, total: 3 },
    });
    renderApp('/');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(within(nav).getByRole('link', { name: /Team/ })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: /Audit Logs/ })).toBeInTheDocument();
    expect(await within(nav).findByLabelText('3 pending approvals')).toBeInTheDocument();
  });

  it('shows an access message when an Operator opens an Owner-only page directly', async () => {
    mockApi(baseHandlers('OPERATOR'));
    renderApp('/team');
    expect(await screen.findByText('You do not have access to this page')).toBeInTheDocument();
  });

  it('redirects to login with ?next= when there is no session', async () => {
    mockApi({ 'GET /auth/me': apiError(401, 'UNAUTHENTICATED', 'Authentication required') });
    const { router } = renderApp('/executions?status=FAILED');
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(router.state.location.search).toBe(`?next=${encodeURIComponent('/executions?status=FAILED')}`);
  });

  it('signs out from the user menu', async () => {
    const mock = mockApi({ ...baseHandlers('OWNER'), 'GET /dashboard/summary': makeDashboard(), 'POST /auth/logout': undefined });
    const { router } = renderApp('/');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /user menu for olivia owner/i }));
    await user.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(mock.callsTo('POST', '/auth/logout')).toHaveLength(1);
  });

  it('shows the unread notification count on the bell', async () => {
    mockApi({ ...baseHandlers('OWNER'), 'GET /dashboard/summary': makeDashboard(), 'GET /notifications/unread-count': { count: 4 } });
    renderApp('/');
    expect(await screen.findByRole('button', { name: 'Notifications, 4 unread' })).toBeInTheDocument();
  });
});
