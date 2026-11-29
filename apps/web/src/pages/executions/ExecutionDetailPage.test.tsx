import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ExecutionDetailDto } from '@forgeops/contracts';
import { apiError, mockApi, renderApp } from '../../test/utils';
import { EXECUTION_ID, WORKFLOW_ID, VERSION_ID, baseHandlers, makeExecution } from '../../test/fixtures';

const path = `/executions/${EXECUTION_ID}`;

afterEach(() => {
  vi.useRealTimers();
});

describe('ExecutionDetailPage (monitor)', () => {
  it('polls every 3 s while running and stops once the execution is terminal', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const responses: ExecutionDetailDto[] = [
      makeExecution({ status: 'RUNNING' }),
      makeExecution({ status: 'COMPLETED', completedAt: '2026-11-30T09:00:10.000Z', durationMs: 9000, completedStepCount: 2 }),
    ];
    let n = 0;
    const mock = mockApi({
      ...baseHandlers('OWNER'),
      [`GET /executions/${EXECUTION_ID}`]: () => responses[Math.min(n++, responses.length - 1)],
      [`GET /executions/${EXECUTION_ID}/logs`]: { items: [{ id: 'l1', executionId: EXECUTION_ID, stepId: 'log-message', level: 'info', message: 'hello world', createdAt: '2026-11-30T09:00:01.500Z' }], nextAfterId: 'l1' },
    });
    renderApp(path);
    expect(await screen.findByRole('heading', { name: /Running/ })).toBeInTheDocument();
    expect(await screen.findByText('hello world')).toBeInTheDocument();
    expect(mock.callsTo('GET', `/executions/${EXECUTION_ID}`)).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    await waitFor(() => expect(mock.callsTo('GET', `/executions/${EXECUTION_ID}`)).toHaveLength(2));
    expect(await screen.findByRole('heading', { name: /Completed/ })).toBeInTheDocument();

    // The second poll of logs uses the cursor from the first response.
    await waitFor(() => expect(mock.callsTo('GET', `/executions/${EXECUTION_ID}/logs`).some((c) => c.query.get('afterId') === 'l1')).toBe(true));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(mock.callsTo('GET', `/executions/${EXECUTION_ID}`)).toHaveLength(2);
    expect(screen.getByText(/Final state/)).toBeInTheDocument();
  });

  it('cancels only after confirmation', async () => {
    let cancelled = false;
    const mock = mockApi({
      ...baseHandlers('OWNER'),
      [`GET /executions/${EXECUTION_ID}`]: () => makeExecution({ status: cancelled ? 'CANCELLING' : 'RUNNING' }),
      [`GET /executions/${EXECUTION_ID}/logs`]: { items: [], nextAfterId: null },
      [`POST /executions/${EXECUTION_ID}/cancel`]: () => {
        cancelled = true;
        return makeExecution({ status: 'CANCELLING', cancelRequestedAt: '2026-11-30T09:00:05.000Z' });
      },
    });
    renderApp(path);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Cancel execution' }));

    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel this execution?' });
    // Backing out sends nothing.
    await user.click(within(dialog).getByRole('button', { name: 'Keep running' }));
    expect(mock.callsTo('POST', `/executions/${EXECUTION_ID}/cancel`)).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Cancel execution' }));
    const again = await screen.findByRole('alertdialog', { name: 'Cancel this execution?' });
    await user.click(within(again).getByRole('button', { name: 'Cancel execution' }));
    await waitFor(() => expect(mock.callsTo('POST', `/executions/${EXECUTION_ID}/cancel`)).toHaveLength(1));
    expect(await screen.findByText('Cancellation requested')).toBeInTheDocument();
  });

  it('hides cancel from Operators', async () => {
    mockApi({
      ...baseHandlers('OPERATOR'),
      [`GET /executions/${EXECUTION_ID}`]: makeExecution({ status: 'RUNNING' }),
      [`GET /executions/${EXECUTION_ID}/logs`]: { items: [], nextAfterId: null },
    });
    renderApp(path);
    expect(await screen.findByRole('heading', { name: /Running/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel execution' })).not.toBeInTheDocument();
  });

  it('links to the pending approval while waiting', async () => {
    mockApi({
      ...baseHandlers('OWNER'),
      [`GET /executions/${EXECUTION_ID}`]: makeExecution({ status: 'WAITING_FOR_APPROVAL', pendingApprovalId: 'appr-1' }),
      [`GET /executions/${EXECUTION_ID}/logs`]: { items: [], nextAfterId: null },
    });
    renderApp(path);
    const link = await screen.findByRole('link', { name: 'Review approval' });
    expect(link).toHaveAttribute('href', '/approvals/appr-1');
  });

  it('"Run again" starts a new execution of the same pinned version with an idempotency key', async () => {
    const mock = mockApi({
      ...baseHandlers('OWNER'),
      [`GET /executions/${EXECUTION_ID}`]: makeExecution({ status: 'FAILED', failureCategory: 'PERMANENT', failureReason: 'Bad input', completedAt: '2026-11-30T09:00:05.000Z' }),
      [`GET /executions/${EXECUTION_ID}/logs`]: { items: [], nextAfterId: null },
      [`POST /workflows/${WORKFLOW_ID}/executions`]: { executionId: 'new-exec', workflowVersionId: VERSION_ID },
      'GET /executions/new-exec': makeExecution({ id: 'new-exec', status: 'QUEUED' }),
      'GET /executions/new-exec/logs': { items: [], nextAfterId: null },
    });
    const { router } = renderApp(path);
    const user = userEvent.setup();
    expect(await screen.findByText('Bad input')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Run again' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Run again?' });
    await user.click(within(dialog).getByRole('button', { name: 'Start new execution' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/executions/new-exec'));
    const call = mock.callsTo('POST', `/workflows/${WORKFLOW_ID}/executions`)[0]!;
    expect(call.body).toEqual({ workflowVersionId: VERSION_ID });
    expect(call.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('shows an error state with retry when the execution cannot be loaded', async () => {
    mockApi({ ...baseHandlers('OWNER'), [`GET /executions/${EXECUTION_ID}`]: apiError(503, 'UNAVAILABLE', 'Database unavailable') });
    renderApp(path);
    expect(await screen.findByText('Database unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
