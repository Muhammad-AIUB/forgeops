import { expect, test, type Page } from '@playwright/test';
import { pageFor, runInfo } from './support';

/**
 * Two Owners edit the same workflow draft in two browsers against the real stack (optimistic
 * concurrency, draft revisions). Nothing is mocked: the conflicts come from the API and PostgreSQL.
 */
test.describe.configure({ mode: 'serial' });

const message = (page: Page) => page.getByRole('textbox', { name: 'Message', exact: true });

async function saveDraft(page: Page) {
  await page.getByRole('button', { name: 'Save draft' }).click();
}

test('two users editing the same draft: the stale save and the stale publish are rejected and recovered', async ({ browser }) => {
  const info = runInfo();
  const workflowName = `e2e-ui-${info.run} Concurrent draft`;

  // Owner A creates the workflow and saves a first step (revision 2).
  const a = await pageFor(browser, 'owner');
  await a.goto('/workflows');
  await a.getByRole('button', { name: 'New workflow' }).click();
  const create = a.getByRole('dialog', { name: 'New workflow' });
  await create.getByLabel('Name').fill(workflowName);
  await create.getByRole('button', { name: 'Create workflow' }).click();
  await expect(a).toHaveURL(/\/workflows\/[0-9a-f-]{36}\/builder$/);
  const builderUrl = new URL(a.url()).pathname;
  await expect(a.getByText('Revision 1', { exact: true })).toBeVisible();

  await a.getByRole('button', { name: 'Add step' }).first().click();
  await a.getByRole('dialog', { name: 'Add a step' }).getByRole('button', { name: 'Add Log message' }).click();
  await message(a).fill('base text');
  await saveDraft(a);
  await expect(a.getByText('Revision 2', { exact: true })).toBeVisible();

  // Owner B (the run's second Owner) opens the same draft at revision 2.
  const b = await pageFor(browser, 'approver');
  await b.goto(builderUrl);
  await expect(b.getByText('Revision 2', { exact: true })).toBeVisible();
  await b.getByRole('button', { name: /^Step 1:/ }).click();
  await expect(message(b)).toHaveValue('base text');

  // A saves first (revision 3).
  await message(a).fill('edited by A');
  await saveDraft(a);
  await expect(a.getByText('Revision 3', { exact: true })).toBeVisible();

  // B's save of revision 2 is rejected; B's text is kept and nothing was overwritten.
  await message(b).fill('edited by B');
  await saveDraft(b);
  await expect(b.getByText('Draft not saved: someone else changed this draft', { exact: true })).toBeVisible();
  await expect(b.getByText(/server now has revision 3 of the draft; you were editing revision 2/)).toBeVisible();
  await expect(message(b)).toHaveValue('edited by B');
  await expect(b.getByRole('button', { name: 'Save draft' })).toBeDisabled();

  // B loads the latest draft (A's revision 3), then deliberately re-applies their own version and saves revision 4.
  await b.getByRole('button', { name: 'Load latest draft' }).click();
  await expect(b.getByText('Revision 3', { exact: true })).toBeVisible();
  await b.getByRole('button', { name: /^Step 1:/ }).click();
  await expect(message(b)).toHaveValue('edited by A');
  await expect(b.getByText('Your changes from before the reload', { exact: true })).toBeVisible();
  await b.getByRole('button', { name: 'Re-apply my changes' }).click();
  await b.getByRole('button', { name: /^Step 1:/ }).click();
  await expect(message(b)).toHaveValue('edited by B');
  await saveDraft(b);
  await expect(b.getByText('Revision 4', { exact: true })).toBeVisible();

  // A still holds revision 3: publishing it is rejected and nothing is published.
  await a.getByRole('button', { name: 'Publish', exact: true }).click();
  await a.getByRole('dialog', { name: 'Publish a new version' }).getByRole('button', { name: 'Publish version' }).click();
  await expect(a.getByText('Not published: someone else changed this draft', { exact: true })).toBeVisible();
  await expect(a.getByText('Never published', { exact: true })).toBeVisible();

  // A loads revision 4 (B's content) and publishes exactly that revision.
  await a.getByRole('button', { name: 'Load latest draft' }).click();
  await expect(a.getByText('Revision 4', { exact: true })).toBeVisible();
  await a.getByRole('button', { name: /^Step 1:/ }).click();
  await expect(message(a)).toHaveValue('edited by B');
  await a.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await a.getByRole('button', { name: 'Publish', exact: true }).click();
  const dialog = a.getByRole('dialog', { name: 'Publish a new version' });
  await dialog.getByLabel('Change note').fill('e2e-ui concurrent draft');
  await dialog.getByRole('button', { name: 'Publish version' }).click();
  await expect(a.getByText('Published version v1.')).toBeVisible();
  await expect(a.getByRole('row').filter({ hasText: 'e2e-ui concurrent draft' })).toBeVisible();

  await a.context().close();
  await b.context().close();
});
