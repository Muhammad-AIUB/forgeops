import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { apiError, mockApi, renderApp } from '../../../test/utils';
import { DRAFT_ID, WORKFLOW_ID, baseHandlers, makeCatalog, makeWorkflow } from '../../../test/fixtures';

const builderPath = `/workflows/${WORKFLOW_ID}/builder`;

function setup(extra: Record<string, unknown> = {}) {
  const mock = mockApi({
    ...baseHandlers('OWNER'),
    [`GET /workflows/${WORKFLOW_ID}`]: makeWorkflow(),
    'GET /activities': makeCatalog(),
    ...extra,
  });
  const app = renderApp(builderPath);
  return { mock, ...app, user: userEvent.setup() };
}

async function addActivity(user: ReturnType<typeof userEvent.setup>, displayName: string) {
  await user.click(screen.getAllByRole('button', { name: 'Add step' })[0]!);
  const dialog = await screen.findByRole('dialog', { name: 'Add a step' });
  await user.click(within(dialog).getByRole('button', { name: `Add ${displayName}` }));
}

function stepList() {
  return screen.getByRole('list', { name: 'Workflow steps' });
}

describe('WorkflowBuilderPage', () => {
  it('adds steps from the catalog and shows live validation messages', async () => {
    const { user } = setup();
    expect(await screen.findByText('No steps yet')).toBeInTheDocument();

    await addActivity(user, 'Log message');
    expect(within(stepList()).getByText('Log message')).toBeInTheDocument();
    // The required "message" input is empty: live validation reports it.
    expect(screen.getByText(/1 issue to fix/)).toBeInTheDocument();
    expect(screen.getByText('This field is required.')).toBeInTheDocument();

    await user.type(screen.getByLabelText(/^Message/), 'Starting release checks');
    expect(screen.getByText('Definition is valid.')).toBeInTheDocument();
  });

  it('marks unavailable activities and does not allow adding them', async () => {
    const { user } = setup();
    await screen.findByText('No steps yet');
    await user.click(screen.getAllByRole('button', { name: 'Add step' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Add a step' });
    expect(within(dialog).getByRole('button', { name: 'Add Check URL' })).toBeDisabled();
    expect(within(dialog).getAllByText(/network egress restrictions/).length).toBeGreaterThan(0);
  });

  it('locks the approval toggle for activities whose Registry minimum requires approval', async () => {
    const { user } = setup();
    await screen.findByText('No steps yet');
    await addActivity(user, 'Simulated deployment');
    const locked = screen.getByRole('switch', { name: /require human approval/i });
    expect(locked).toBeChecked();
    expect(locked).toBeDisabled();
    expect(screen.getByText(/Required by the Activity Registry/)).toBeInTheDocument();

    await addActivity(user, 'Wait');
    const optional = screen.getByRole('switch', { name: /require human approval/i });
    expect(optional).not.toBeChecked();
    expect(optional).toBeEnabled();
    await user.click(optional);
    expect(optional).toBeChecked();
  });

  it('reorders with buttons and the keyboard, and removes steps', async () => {
    const { user } = setup();
    await screen.findByText('No steps yet');
    await addActivity(user, 'Log message');
    await addActivity(user, 'Wait');
    await addActivity(user, 'Compute checksum');

    const names = () => within(stepList()).getAllByRole('button', { name: /^Step \d+:/ }).map((b) => b.getAttribute('aria-label')?.replace(/,.*$/, ''));
    expect(names()).toEqual(['Step 1: Log message', 'Step 2: Wait', 'Step 3: Compute checksum']);

    await user.click(screen.getByRole('button', { name: 'Move step 3 up' }));
    expect(names()).toEqual(['Step 1: Log message', 'Step 2: Compute checksum', 'Step 3: Wait']);
    expect(screen.getByRole('button', { name: 'Move step 1 up' })).toBeDisabled();

    // Keyboard: Alt+ArrowDown on the focused first step moves it down.
    within(stepList()).getByRole('button', { name: /^Step 1: Log message/ }).focus();
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(names()).toEqual(['Step 1: Compute checksum', 'Step 2: Log message', 'Step 3: Wait']);

    await user.click(screen.getByRole('button', { name: 'Remove step 1' }));
    expect(names()).toEqual(['Step 1: Log message', 'Step 2: Wait']);
  });

  it('reports duplicate step ids', async () => {
    const { user } = setup();
    await screen.findByText('No steps yet');
    await addActivity(user, 'Wait');
    await addActivity(user, 'Wait');
    const idInput = screen.getByLabelText(/^Step ID/);
    expect(idInput).toHaveValue('wait-2');
    await user.clear(idInput);
    await user.type(idInput, 'wait');
    expect(screen.getAllByText(/Step id "wait" is used more than once/).length).toBeGreaterThan(0);
  });

  it('saves the draft with the contract payload shape and enables publish', async () => {
    const { user, mock } = setup({
      [`PUT /workflows/${WORKFLOW_ID}/draft`]: (call: { body: unknown }) => ({
        id: DRAFT_ID,
        workflowId: WORKFLOW_ID,
        status: 'DRAFT',
        versionNumber: null,
        definition: (call.body as { definition: unknown }).definition,
        registryVersion: null,
        createdAt: new Date().toISOString(),
        createdBy: 'u',
        publishedAt: null,
        publishedBy: null,
        changeNote: null,
      }),
      [`POST /workflows/${WORKFLOW_ID}/versions`]: { id: 'v1', versionNumber: 1 },
      [`GET /workflows/${WORKFLOW_ID}/versions`]: { items: [], page: 1, pageSize: 100, total: 0 },
    });
    await screen.findByText('No steps yet');
    await addActivity(user, 'Log message');
    await user.type(screen.getByLabelText(/^Message/), 'hello');
    await addActivity(user, 'Simulated deployment');
    await user.selectOptions(screen.getByLabelText(/^Environment/), 'staging');
    await user.type(screen.getByLabelText(/^Version label/), 'v1.2.3');

    const publish = screen.getByRole('button', { name: 'Publish' });
    expect(publish).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(mock.callsTo('PUT', `/workflows/${WORKFLOW_ID}/draft`)).toHaveLength(1));
    const sent = mock.callsTo('PUT', `/workflows/${WORKFLOW_ID}/draft`)[0]!;
    expect(sent.headers['x-csrf-token']).toBe('test-csrf-token');
    expect(sent.body).toEqual({
      definition: {
        steps: [
          { id: 'log-message', name: 'Log message', activityType: 'core.log-message', activityVersion: 1, inputs: { level: 'info', message: 'hello' } },
          {
            id: 'simulated-deploy',
            name: 'Simulated deployment',
            activityType: 'release.simulated-deploy',
            activityVersion: 1,
            inputs: { environment: 'staging', version: 'v1.2.3' },
            requiresApproval: true,
          },
        ],
      },
    });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Publish' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Publish' }));
    const dialog = await screen.findByRole('dialog', { name: 'Publish a new version' });
    await user.type(within(dialog).getByLabelText(/Change note/), 'First release');
    await user.click(within(dialog).getByRole('button', { name: 'Publish version' }));
    await waitFor(() => expect(mock.callsTo('POST', `/workflows/${WORKFLOW_ID}/versions`)).toHaveLength(1));
    expect(mock.callsTo('POST', `/workflows/${WORKFLOW_ID}/versions`)[0]?.body).toEqual({ draftId: DRAFT_ID, changeNote: 'First release' });
  });

  it('sends the in-memory definition to server validation and shows server issues', async () => {
    const { user, mock } = setup({
      [`POST /workflows/${WORKFLOW_ID}/draft/validate`]: {
        valid: false,
        issues: [{ path: 'steps[0].inputs.seconds', code: 'INVALID_INPUT', message: 'Too big' }],
      },
    });
    await screen.findByText('No steps yet');
    await addActivity(user, 'Wait');
    await user.click(screen.getByRole('button', { name: 'Validate on server' }));
    expect(await screen.findByText(/Server reported 1 issue/)).toBeInTheDocument();
    expect(mock.callsTo('POST', `/workflows/${WORKFLOW_ID}/draft/validate`)[0]?.body).toEqual({
      definition: { steps: [{ id: 'wait', name: 'Wait', activityType: 'core.wait', activityVersion: 1, inputs: { seconds: 5 } }] },
    });
  });

  it('surfaces server rejections of a draft save', async () => {
    const { user } = setup({
      [`PUT /workflows/${WORKFLOW_ID}/draft`]: apiError(422, 'INVALID_DEFINITION', 'Definition is invalid', {
        issues: [{ path: 'steps[0].activityType', code: 'UNKNOWN_ACTIVITY', message: 'Unknown activity' }],
      }),
    });
    await screen.findByText('No steps yet');
    await addActivity(user, 'Wait');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText('The server rejected the definition:')).toBeInTheDocument();
    expect(screen.getByText(/Unknown activity/)).toBeInTheDocument();
  });

  it('asks before leaving with unsaved changes', async () => {
    const { user, router } = setup({ 'GET /workflows': { items: [], page: 1, pageSize: 20, total: 0 }, 'GET /projects': { items: [], page: 1, pageSize: 100, total: 0 } });
    await screen.findByText('No steps yet');
    await addActivity(user, 'Wait');
    await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', { name: /Workflows/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave without saving?' });
    await user.click(within(dialog).getByRole('button', { name: 'Stay' }));
    expect(router.state.location.pathname).toBe(builderPath);
  });
});
