import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { apiError, mockApi, renderApp } from '../../test/utils';
import { baseHandlers, makeDashboard, makeExecution } from '../../test/fixtures';

describe('DashboardPage', () => {
  it('shows a loading state while the summary is pending', async () => {
    mockApi({ ...baseHandlers('OWNER'), 'GET /dashboard/summary': () => new Promise(() => undefined) });
    renderApp('/');
    expect(await screen.findByRole('status', { name: /loading overview/i })).toBeInTheDocument();
  });

  it('shows an empty state with a create action when there are no workflows', async () => {
    mockApi({
      ...baseHandlers('OWNER'),
      'GET /dashboard/summary': makeDashboard({ workflows: { total: 0, active: 0, archived: 0 }, executions: { ...makeDashboard().executions, total: 0 } }),
    });
    renderApp('/');
    expect(await screen.findByText('No workflows yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Create your first workflow' })).toHaveAttribute('href', '/workflows?new=1');
  });

  it('tells an Operator to ask an Owner instead of offering create', async () => {
    mockApi({
      ...baseHandlers('OPERATOR'),
      'GET /dashboard/summary': makeDashboard({ workflows: { total: 0, active: 0, archived: 0 }, executions: { ...makeDashboard().executions, total: 0 } }),
    });
    renderApp('/');
    expect(await screen.findByText('Ask a workspace Owner to create a workflow.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Create your first workflow' })).not.toBeInTheDocument();
  });

  it('shows an error state and retries', async () => {
    let fail = true;
    const mock = mockApi({
      ...baseHandlers('OWNER'),
      'GET /dashboard/summary': () => (fail ? apiError(500, 'INTERNAL', 'Summary failed') : makeDashboard()),
    });
    renderApp('/');
    expect(await screen.findByText('Could not load the overview')).toBeInTheDocument();
    fail = false;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Execution trend')).toBeInTheDocument();
    await waitFor(() => expect(mock.callsTo('GET', '/dashboard/summary')).toHaveLength(2));
  });

  it('renders KPIs, the SVG trend chart, health and recent failures', async () => {
    mockApi({
      ...baseHandlers('OWNER'),
      'GET /dashboard/summary': makeDashboard({
        health: 'degraded',
        recentFailures: [makeExecution({ status: 'FAILED', failureReason: 'Checksum mismatch' })],
      }),
    });
    renderApp('/');
    expect(await screen.findByText('Active workflows')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Executions per day for the last 14 days/ })).toBeInTheDocument();
    expect(screen.getByText('Degraded')).toBeInTheDocument();
    expect(screen.getByText('Checksum mismatch')).toBeInTheDocument();
    expect(screen.getByText('Nothing waiting for approval')).toBeInTheDocument();
  });
});
