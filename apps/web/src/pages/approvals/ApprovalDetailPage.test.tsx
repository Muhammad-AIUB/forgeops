import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockApi, renderApp, apiError } from '../../test/utils';
import { APPROVAL_ID, baseHandlers, makeApproval } from '../../test/fixtures';

const path = `/approvals/${APPROVAL_ID}`;

describe('ApprovalDetailPage', () => {
  it('shows context: risk, simulated badge, inputs and requester', async () => {
    mockApi({ ...baseHandlers('OWNER'), [`GET /approvals/${APPROVAL_ID}`]: makeApproval() });
    renderApp(path);
    expect(await screen.findByRole('heading', { name: /Deploy to staging/ })).toBeInTheDocument();
    expect(screen.getAllByText('High risk').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Simulated').length).toBeGreaterThan(0);
    expect(screen.getByText(/Expires in/)).toBeInTheDocument();
    expect(screen.getByLabelText('Step inputs')).toHaveTextContent('"environment": "staging"');
  });

  it('approves once with an optional comment, even on a double click', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const decided = makeApproval({ status: 'APPROVED', canDecide: false, decidedByName: 'Olivia Owner', decidedAt: '2026-11-30T09:05:00.000Z', reason: 'Looks good' });
    let approved = false;
    const mock = mockApi({
      ...baseHandlers('OWNER'),
      [`GET /approvals/${APPROVAL_ID}`]: () => (approved ? decided : makeApproval()),
      [`POST /approvals/${APPROVAL_ID}/approve`]: async () => {
        await gate;
        approved = true;
        return decided;
      },
    });
    renderApp(path);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/Comment/), 'Looks good');
    const approve = screen.getByRole('button', { name: 'Approve step' });
    await user.dblClick(approve);
    await user.click(approve);
    release();
    expect(await screen.findByText('Decided by')).toBeInTheDocument();
    expect(mock.callsTo('POST', `/approvals/${APPROVAL_ID}/approve`)).toHaveLength(1);
    expect(mock.callsTo('POST', `/approvals/${APPROVAL_ID}/approve`)[0]?.body).toEqual({ comment: 'Looks good' });
  });

  it('requires a reason to reject', async () => {
    const mock = mockApi({
      ...baseHandlers('OWNER'),
      [`GET /approvals/${APPROVAL_ID}`]: makeApproval(),
      [`POST /approvals/${APPROVAL_ID}/reject`]: makeApproval({ status: 'REJECTED', canDecide: false, reason: 'Wrong version' }),
    });
    renderApp(path);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('radio', { name: 'Reject' }));
    await user.click(screen.getByRole('button', { name: 'Reject step' }));
    expect(screen.getByText('A rejection reason is required')).toBeInTheDocument();
    expect(mock.callsTo('POST', `/approvals/${APPROVAL_ID}/reject`)).toHaveLength(0);

    await user.type(screen.getByLabelText(/Rejection reason/), 'Wrong version');
    await user.click(screen.getByRole('button', { name: 'Reject step' }));
    await waitFor(() => expect(mock.callsTo('POST', `/approvals/${APPROVAL_ID}/reject`)).toHaveLength(1));
    expect(mock.callsTo('POST', `/approvals/${APPROVAL_ID}/reject`)[0]?.body).toEqual({ reason: 'Wrong version' });
  });

  it('disables decisions and explains why when canDecide is false', async () => {
    mockApi({
      ...baseHandlers('OWNER'),
      [`GET /approvals/${APPROVAL_ID}`]: makeApproval({ canDecide: false, cannotDecideReason: 'You started this execution; another Owner must approve it.' }),
    });
    renderApp(path);
    expect(await screen.findByText('You cannot decide this approval')).toBeInTheDocument();
    expect(screen.getAllByText('You started this execution; another Owner must approve it.').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Approve step' })).toBeDisabled();
  });

  it('shows a clear message when the approval was already decided elsewhere', async () => {
    mockApi({
      ...baseHandlers('OWNER'),
      [`GET /approvals/${APPROVAL_ID}`]: makeApproval(),
      [`POST /approvals/${APPROVAL_ID}/approve`]: apiError(409, 'APPROVAL_ALREADY_DECIDED', 'already decided'),
    });
    renderApp(path);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Approve step' }));
    expect(await screen.findByText(/already been decided/)).toBeInTheDocument();
  });
});
