import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition, WorkflowVersionDto } from '@forgeops/contracts';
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
    // A move focuses the moved step on the next animation frame; wait for it so it cannot steal focus below.
    await waitFor(() => expect(within(stepList()).getByRole('button', { name: /^Step 2: Compute checksum/ })).toHaveFocus());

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
        revision: 1,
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
    // No draft was loaded, so the builder asks the server to create the first one.
    expect(sent.body).toEqual({
      draftId: null,
      expectedRevision: null,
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
    expect(mock.callsTo('POST', `/workflows/${WORKFLOW_ID}/versions`)[0]?.body).toEqual({ draftId: DRAFT_ID, expectedRevision: 1, changeNote: 'First release' });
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

  describe('draft revisions and conflicts', () => {
    const logStep = (id: string, message: string) => ({
      id,
      name: `Log ${id}`,
      activityType: 'core.log-message',
      activityVersion: 1,
      inputs: { level: 'info', message },
    });
    function draft(revision: number, definition: WorkflowDefinition, id = DRAFT_ID): WorkflowVersionDto {
      return {
        id,
        workflowId: WORKFLOW_ID,
        status: 'DRAFT',
        versionNumber: null,
        revision,
        definition,
        registryVersion: null,
        createdAt: '2026-11-30T09:00:00.000Z',
        createdBy: 'u',
        publishedAt: null,
        publishedBy: null,
        changeNote: null,
      };
    }
    const THEIRS: WorkflowDefinition = { steps: [logStep('theirs', 'from someone else')] };
    const conflict409 = (expectedRevision: number, currentRevision: number) =>
      apiError(409, 'DRAFT_REVISION_CONFLICT', 'The draft was changed by someone else.', {
        expectedDraftId: DRAFT_ID,
        expectedRevision,
        currentDraftId: DRAFT_ID,
        currentRevision,
      });

    /** The workflow GET returns `server.current`; tests change it to simulate another user's save. */
    function setupWithDraft(revision: number, handlers: Record<string, unknown> = {}) {
      const server = { current: makeWorkflow({ hasDraft: true, stepCount: 1, draft: draft(revision, { steps: [logStep('base', 'base')] }) }) };
      const app = setup({ [`GET /workflows/${WORKFLOW_ID}`]: () => server.current, ...handlers });
      return { ...app, server };
    }
    async function editMessage(user: ReturnType<typeof userEvent.setup>, text: string) {
      const input = await screen.findByLabelText(/^Message/);
      await user.clear(input);
      await user.type(input, text);
    }

    it('sends the loaded revision and tracks the revision returned by each successful save', async () => {
      let revision = 3;
      const { user, mock } = setupWithDraft(3, {
        [`PUT /workflows/${WORKFLOW_ID}/draft`]: (call: { body: { definition: WorkflowDefinition } }) => draft(++revision, call.body.definition),
      });
      expect(await screen.findByText('Revision 3')).toBeInTheDocument();

      await editMessage(user, 'first edit');
      await user.click(screen.getByRole('button', { name: 'Save draft' }));
      expect(await screen.findByText('Revision 4')).toBeInTheDocument();
      await editMessage(user, 'second edit');
      await user.click(screen.getByRole('button', { name: 'Save draft' }));
      expect(await screen.findByText('Revision 5')).toBeInTheDocument();

      const puts = mock.callsTo('PUT', `/workflows/${WORKFLOW_ID}/draft`);
      expect(puts.map((c) => (c.body as { draftId: string; expectedRevision: number }).expectedRevision)).toEqual([3, 4]);
      expect(puts.every((c) => (c.body as { draftId: string }).draftId === DRAFT_ID)).toBe(true);
    });

    it('shows a conflict on a stale save, keeps the unsaved content and does not retry', async () => {
      const { user, mock } = setupWithDraft(3, { [`PUT /workflows/${WORKFLOW_ID}/draft`]: conflict409(3, 5) });
      await editMessage(user, 'my unsaved words');
      await user.click(screen.getByRole('button', { name: 'Save draft' }));

      expect(await screen.findByText('Draft not saved: someone else changed this draft')).toBeInTheDocument();
      expect(screen.getAllByRole('alert').some((a) => a.textContent?.includes('someone else changed this draft'))).toBe(true);
      expect(screen.getByText(/server now has revision 5 of the draft; you were editing revision 3/)).toBeInTheDocument();
      expect(screen.getByText(/Nothing was overwritten/)).toBeInTheDocument();
      // The user's content is untouched and still unsaved.
      expect(screen.getByLabelText(/^Message/)).toHaveValue('my unsaved words');
      expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
      // Save, Publish and Discard are blocked until the latest draft is loaded: no retry loop.
      expect(screen.getByRole('button', { name: 'Save draft' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Discard' })).toBeDisabled();
      expect(mock.callsTo('PUT', `/workflows/${WORKFLOW_ID}/draft`)).toHaveLength(1);
    });

    it('reloads the latest server draft on request and lets the user re-apply their own version', async () => {
      const { user, mock, server } = setupWithDraft(3, {
        [`PUT /workflows/${WORKFLOW_ID}/draft`]: (call: { body: { expectedRevision: number; definition: WorkflowDefinition } }) =>
          call.body.expectedRevision === 5 ? draft(6, call.body.definition) : conflict409(call.body.expectedRevision, 5),
      });
      await editMessage(user, 'from me');
      // Meanwhile another user saved revision 5 with different content.
      server.current = makeWorkflow({ hasDraft: true, stepCount: 1, draft: draft(5, THEIRS) });
      await user.click(screen.getByRole('button', { name: 'Save draft' }));
      await screen.findByText('Draft not saved: someone else changed this draft');

      await user.click(screen.getByRole('button', { name: 'Load latest draft' }));
      // The builder now shows the other user's revision 5, and the conflict is resolved.
      expect(await screen.findByText('Revision 5')).toBeInTheDocument();
      expect(screen.getByLabelText(/^Message/)).toHaveValue('from someone else');
      expect(screen.queryByText('Draft not saved: someone else changed this draft')).not.toBeInTheDocument();
      // A copy of the user's own version stays available.
      expect(screen.getByText('Your changes from before the reload')).toBeInTheDocument();
      expect(screen.getByText(/"from me"/)).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Re-apply my changes' }));
      expect(screen.getByLabelText(/^Message/)).toHaveValue('from me');
      // Nothing is saved until the user saves explicitly, now on top of revision 5.
      expect(mock.callsTo('PUT', `/workflows/${WORKFLOW_ID}/draft`)).toHaveLength(1);
      await user.click(screen.getByRole('button', { name: 'Save draft' }));
      expect(await screen.findByText('Revision 6')).toBeInTheDocument();
      const last = mock.callsTo('PUT', `/workflows/${WORKFLOW_ID}/draft`).at(-1)!.body as { draftId: string; expectedRevision: number; definition: WorkflowDefinition };
      expect(last).toMatchObject({ draftId: DRAFT_ID, expectedRevision: 5 });
      expect(last.definition.steps[0]!.inputs).toMatchObject({ message: 'from me' });
    });

    it('keeps the unsaved content when reloading fails', async () => {
      let fail = false;
      const { user } = setupWithDraft(3, {
        [`PUT /workflows/${WORKFLOW_ID}/draft`]: conflict409(3, 4),
        [`GET /workflows/${WORKFLOW_ID}`]: () => (fail ? apiError(503, 'UNAVAILABLE', 'Down') : makeWorkflow({ hasDraft: true, draft: draft(3, { steps: [logStep('base', 'base')] }) })),
      });
      await editMessage(user, 'precious');
      await user.click(screen.getByRole('button', { name: 'Save draft' }));
      await screen.findByText('Draft not saved: someone else changed this draft');
      fail = true;
      await user.click(screen.getByRole('button', { name: 'Load latest draft' }));
      expect(await screen.findByText(/Could not load the latest draft/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Message/)).toHaveValue('precious');
      expect(screen.getByText('Draft not saved: someone else changed this draft')).toBeInTheDocument();
    });

    it('discards only the loaded revision and never deletes a newer draft saved by someone else', async () => {
      const { user, mock } = setupWithDraft(3, { [`DELETE /workflows/${WORKFLOW_ID}/draft`]: conflict409(3, 4) });
      await editMessage(user, 'keep me');
      await user.click(screen.getByRole('button', { name: 'Discard' }));
      const confirm = await screen.findByRole('alertdialog', { name: 'Discard the saved draft?' });
      await user.click(within(confirm).getByRole('button', { name: 'Discard' }));

      expect(await screen.findByText('Not discarded: someone else changed this draft', { exact: true })).toBeInTheDocument();
      expect(screen.getByText(/Nothing was discarded/)).toBeInTheDocument();
      const call = mock.callsTo('DELETE', `/workflows/${WORKFLOW_ID}/draft`)[0]!;
      expect(Object.fromEntries(call.query)).toEqual({ draftId: DRAFT_ID, expectedRevision: '3' });
      // The user's content is kept and no further destructive action is possible until reload.
      expect(screen.getByLabelText(/^Message/)).toHaveValue('keep me');
      expect(screen.getByRole('button', { name: 'Discard' })).toBeDisabled();
      expect(mock.callsTo('DELETE', `/workflows/${WORKFLOW_ID}/draft`)).toHaveLength(1);
    });

    it('treats discarding a draft that someone else already published or discarded as a conflict', async () => {
      const { user } = setupWithDraft(3, { [`DELETE /workflows/${WORKFLOW_ID}/draft`]: apiError(409, 'NO_DRAFT', 'This workflow has no draft.') });
      await editMessage(user, 'still mine');
      await user.click(screen.getByRole('button', { name: 'Discard' }));
      await user.click(within(await screen.findByRole('alertdialog', { name: 'Discard the saved draft?' })).getByRole('button', { name: 'Discard' }));
      expect(await screen.findByText('Not discarded: someone else changed this draft', { exact: true })).toBeInTheDocument();
      expect(screen.getByText(/was published or discarded by someone else/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Message/)).toHaveValue('still mine');
      expect(screen.getByRole('button', { name: 'Load latest draft' })).toBeInTheDocument();
    });

    it('keeps the builder and unsaved edits when a background refresh of the workflow fails', async () => {
      let failReads = false;
      let revision = 3;
      const { user } = setupWithDraft(3, {
        [`GET /workflows/${WORKFLOW_ID}`]: () =>
          failReads ? apiError(503, 'UNAVAILABLE', 'Down') : makeWorkflow({ hasDraft: true, draft: draft(revision, { steps: [logStep('base', 'base')] }) }),
        [`PUT /workflows/${WORKFLOW_ID}/draft`]: (call: { body: { definition: WorkflowDefinition } }) => {
          failReads = true; // the refetch that follows the successful save fails
          return draft(++revision, call.body.definition);
        },
      });
      await editMessage(user, 'saved once');
      await user.click(screen.getByRole('button', { name: 'Save draft' }));
      expect(await screen.findByText('Revision 4', { exact: true })).toBeInTheDocument();
      expect(await screen.findByText('Could not refresh this workflow')).toBeInTheDocument();
      // The builder is still mounted with its state; further edits are possible and kept.
      await editMessage(user, 'edited after the failed refresh');
      expect(screen.getByLabelText(/^Message/)).toHaveValue('edited after the failed refresh');
      expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    });

    it("starts fresh when navigating to another workflow's builder (no state carried over)", async () => {
      const OTHER_ID = '99999999-9999-4999-8999-999999999999';
      const { user, router } = setup({
        [`GET /workflows/${OTHER_ID}`]: makeWorkflow({ id: OTHER_ID, name: 'Other workflow' }),
        [`PUT /workflows/${WORKFLOW_ID}/draft`]: (call: { body: { definition: WorkflowDefinition } }) => draft(1, call.body.definition),
      });
      // Visit the other builder first so it is cached, then come back.
      await screen.findByText('No steps yet');
      await router.navigate(`/workflows/${OTHER_ID}/builder`);
      await screen.findByRole('heading', { name: 'Builder · Other workflow' });
      await router.navigate(builderPath);
      await screen.findByRole('heading', { name: 'Builder · Release checks' });
      await addActivity(user, 'Wait');
      await user.click(screen.getByRole('button', { name: 'Save draft' }));
      expect(await screen.findByText('Revision 1', { exact: true })).toBeInTheDocument();

      await router.navigate(`/workflows/${OTHER_ID}/builder`);
      await screen.findByRole('heading', { name: 'Builder · Other workflow' });
      // The other workflow shows its own (empty) content and has no draft of its own.
      expect(await screen.findByText('No steps yet')).toBeInTheDocument();
      expect(screen.getByText('No draft')).toBeInTheDocument();
      expect(screen.queryByText('Revision 1', { exact: true })).not.toBeInTheDocument();
    });

    it('handles a stale publish safely: nothing is published, the dialog closes and the conflict is shown', async () => {
      const { user, mock, router } = setupWithDraft(3, { [`POST /workflows/${WORKFLOW_ID}/versions`]: conflict409(3, 4) });
      await screen.findByText('Revision 3');
      await user.click(screen.getByRole('button', { name: 'Publish' }));
      const dialog = await screen.findByRole('dialog', { name: 'Publish a new version' });
      await user.click(within(dialog).getByRole('button', { name: 'Publish version' }));

      expect(await screen.findByText('Not published: someone else changed this draft')).toBeInTheDocument();
      expect(screen.getByText(/Nothing was published/)).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Publish a new version' })).not.toBeInTheDocument());
      expect(mock.callsTo('POST', `/workflows/${WORKFLOW_ID}/versions`)).toHaveLength(1);
      expect(mock.callsTo('POST', `/workflows/${WORKFLOW_ID}/versions`)[0]!.body).toEqual({ draftId: DRAFT_ID, expectedRevision: 3 });
      expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
      expect(router.state.location.pathname).toBe(builderPath);
    });
  });
});
