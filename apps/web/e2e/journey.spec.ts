import { expect, test, type Page } from '@playwright/test';
import { executionIdFromUrl, expectExecutionStatus, mainNav, pageFor, runInfo } from './support';

/**
 * The main product journey through the UI, in order. Shared state (ids, names) flows from one
 * test to the next, so the file runs serially. The API is used only by global setup.
 */
test.describe.configure({ mode: 'serial' });

// Read after global setup has written it (test files are also loaded before setup runs).
let info: ReturnType<typeof runInfo>;
let projectName = '';
let workflowName = '';
test.beforeAll(() => {
  info = runInfo();
  projectName = `e2e-ui-${info.run} Project`;
  workflowName = `e2e-ui-${info.run} Release`;
});
let projectUrl = '';
let workflowId = '';
let approvedExecutionId = '';

async function addStep(page: Page, displayName: string) {
  await page.getByRole('button', { name: 'Add step' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Add a step' });
  await dialog.getByRole('button', { name: `Add ${displayName}` }).click();
  await expect(dialog).toBeHidden();
}

test('2 · Owner creates a project', async ({ browser }) => {
  const page = await pageFor(browser, 'owner');
  await page.goto('/projects');
  await page.getByRole('link', { name: 'New project' }).click();
  await page.getByLabel('Name').fill(projectName);
  await expect(page.getByLabel('Slug')).toHaveValue(`e2e-ui-${info.run}-project`);
  await page.getByLabel('Description').fill('Created by the browser E2E suite');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { level: 1, name: projectName })).toBeVisible();
  await expect(page.getByText('Not connected — no integration configured')).toBeVisible();
  projectUrl = page.url();
  await page.context().close();
});

test('3 · Owner creates a workflow in that project', async ({ browser }) => {
  const page = await pageFor(browser, 'owner');
  await page.goto('/workflows');
  await page.getByRole('button', { name: 'New workflow' }).click();
  const dialog = page.getByRole('dialog', { name: 'New workflow' });
  await dialog.getByLabel('Name').fill(workflowName);
  await dialog.getByLabel('Description').fill('E2E release workflow');
  await dialog.getByLabel('Project').selectOption({ label: projectName });
  await dialog.getByRole('button', { name: 'Create workflow' }).click();
  await expect(page).toHaveURL(/\/workflows\/[0-9a-f-]{36}\/builder$/);
  workflowId = /\/workflows\/([0-9a-f-]{36})\//.exec(page.url())![1]!;

  // The project page lists the new workflow.
  await page.goto(projectUrl);
  await expect(page.getByRole('link', { name: workflowName })).toBeVisible();
  await page.context().close();
});

test('4–6 · Owner builds sequential steps, validates (client + server) and publishes v1', async ({ browser }) => {
  const page = await pageFor(browser, 'owner');
  await page.goto(`/workflows/${workflowId}/builder`);
  await expect(page.getByText('No steps yet')).toBeVisible();

  await addStep(page, 'Log message');
  // Client validation flags the empty required input immediately.
  await expect(page.getByText('1 issue to fix')).toBeVisible();
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(`E2E UI run ${info.run}`);
  await expect(page.getByText('Definition is valid.')).toBeVisible();

  await addStep(page, 'Compute checksum');
  await page.getByRole('textbox', { name: 'Text', exact: true }).fill('forgeops');

  await addStep(page, 'Simulated deployment');
  const approval = page.getByRole('switch', { name: /require human approval/i });
  await expect(approval).toBeChecked();
  await expect(approval).toBeDisabled();
  await expect(page.getByText(/Required by the Activity Registry/)).toBeVisible();
  await expect(page.getByText(/issues? to fix/)).toBeVisible();
  await page.getByLabel('Environment').selectOption('staging');
  await page.getByLabel('Version label').fill('v1.0.0');
  await expect(page.getByText('Definition is valid.')).toBeVisible();

  const steps = page.getByRole('list', { name: 'Workflow steps' });
  await expect(steps.getByRole('button', { name: /^Step \d+:/ })).toHaveText([/Log message/, /Compute checksum/, /Simulated deployment/]);

  // Authoritative server validation of the unsaved content.
  await page.getByRole('button', { name: 'Validate on server' }).click();
  await expect(page.getByText('Server validation passed for the current content.')).toBeVisible();

  await expect(page.getByRole('button', { name: 'Publish' })).toBeDisabled();
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved.')).toBeVisible();
  await expect(page.getByText('Draft saved', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Publish' }).click();
  const dialog = page.getByRole('dialog', { name: 'Publish a new version' });
  await dialog.getByLabel('Change note').fill('e2e-ui first version');
  await dialog.getByRole('button', { name: 'Publish version' }).click();
  await expect(page).toHaveURL(new RegExp(`/workflows/${workflowId}\\?tab=versions$`));
  await expect(page.getByText('Published version v1.')).toBeVisible();
  const row = page.getByRole('row').filter({ hasText: 'e2e-ui first version' });
  await expect(row.getByRole('link', { name: /v1/ })).toBeVisible();
  await expect(row.getByText('Immutable')).toBeVisible();
  await page.context().close();
});

test('7–8 · Operator runs v1 and the monitor shows progress up to WAITING_FOR_APPROVAL', async ({ browser }) => {
  const page = await pageFor(browser, 'operator');
  await page.goto(`/workflows/${workflowId}`);
  await expect(page.getByRole('heading', { level: 1, name: workflowName })).toBeVisible();
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Run ${workflowName}` });
  await expect(dialog.getByLabel('Published version')).toContainText('v1');
  await dialog.getByRole('button', { name: 'Start execution' }).click();
  await expect(page).toHaveURL(/\/executions\/[0-9a-f-]{36}$/);
  approvedExecutionId = executionIdFromUrl(page.url());

  await expectExecutionStatus(page, 'Waiting for approval');
  const steps = page.getByRole('list', { name: 'Execution steps' });
  await expect(steps.getByRole('listitem').nth(0)).toContainText('Succeeded');
  await expect(steps.getByRole('listitem').nth(1)).toContainText('Succeeded');
  await expect(steps.getByRole('listitem').nth(2)).toContainText('Waiting for approval');
  await expect(page.getByText(/Last updated|Updating/)).toBeVisible();

  // 13 · The Operator can see the gate but cannot cancel or approve.
  await expect(page.getByRole('button', { name: 'Cancel execution' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Review approval' }).click();
  await expect(page).toHaveURL(/\/approvals\/[0-9a-f-]{36}$/);
  await expect(page.getByText('You cannot decide this approval')).toBeVisible();
  await expect(page.getByText('Only Owners can approve or reject.').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve step' })).toBeDisabled();
  await page.context().close();
});

test('9–10 · Second Owner approves in the Approval Center; execution completes', async ({ browser }) => {
  const approver = await pageFor(browser, 'approver');
  await approver.goto('/approvals');
  const row = approver.getByRole('row').filter({ hasText: workflowName });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('High risk');
  await expect(row).toContainText('Simulated');
  await row.getByRole('link', { name: 'Simulated deployment' }).click();
  await expect(approver).toHaveURL(/\/approvals\/[0-9a-f-]{36}$/);
  await expect(approver.getByRole('heading', { level: 1 })).toContainText('Simulated deployment');
  await expect(approver.getByText(/Expires in/)).toBeVisible();
  await expect(approver.getByLabel('Step inputs', { exact: true })).toContainText('"environment": "staging"');
  await approver.getByLabel('Comment').fill('e2e-ui approved');
  await approver.getByRole('button', { name: 'Approve step' }).click();
  await expect(approver.getByText('Approved. The execution continues.')).toBeVisible();
  await expect(approver.getByText('Decided by')).toBeVisible();
  await approver.context().close();

  const operator = await pageFor(browser, 'operator');
  await operator.goto(`/executions/${approvedExecutionId}`);
  await expectExecutionStatus(operator, 'Completed');
  await expect(operator.getByText(/Final state/)).toBeVisible();
  await operator.context().close();
});

test('11 · Execution history: list, step outputs and logs', async ({ browser }) => {
  const page = await pageFor(browser, 'operator');
  await page.goto(`/executions?workflowId=${workflowId}`);
  const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: approvedExecutionId.slice(0, 8) }) });
  await expect(row).toContainText('Completed');
  await expect(row).toContainText('3/3');
  await row.getByRole('link', { name: approvedExecutionId.slice(0, 8) }).click();

  const steps = page.getByRole('list', { name: 'Execution steps' });
  const checksum = steps.getByRole('listitem').filter({ hasText: 'Compute checksum' });
  await checksum.getByRole('button', { name: 'Show output' }).click();
  await expect(checksum.getByLabel('Output of step Compute checksum', { exact: true })).toContainText(/"digest": "[a-f0-9]{64}"/);
  const deploy = steps.getByRole('listitem').filter({ hasText: 'Simulated deployment' });
  await deploy.getByRole('button', { name: 'Show output' }).click();
  await expect(deploy.getByLabel('Output of step Simulated deployment', { exact: true })).toContainText('"simulated": true');

  const logs = page.getByRole('table', { name: 'Execution logs' });
  await expect(logs.getByRole('row').first()).toBeVisible();
  await expect(logs).toContainText(`E2E UI run ${info.run}`);
  await page.context().close();
});

test('12 · Owner inspects audit history (publish and approval events)', async ({ browser }) => {
  const page = await pageFor(browser, 'owner');
  await page.goto('/audit');
  await page.getByLabel('Filter by action').fill('approval.approved');
  const approvedRow = page.getByRole('row').filter({ hasText: 'approval.approved' }).filter({ hasText: info.approverName });
  await expect(approvedRow.first()).toBeVisible();
  await approvedRow.first().getByRole('button', { name: 'Show metadata' }).click();
  await expect(page.getByLabel('Event metadata').first()).toBeVisible();

  await page.getByLabel('Filter by action').fill('workflow.published');
  await expect(page.getByRole('row').filter({ hasText: 'workflow.published' }).first()).toBeVisible();
  await page.context().close();
});

test('13 · Operator permissions: no Team/Audit nav, no builder, edit or publish', async ({ browser }) => {
  const page = await pageFor(browser, 'operator');
  await page.goto(`/workflows/${workflowId}`);
  const nav = mainNav(page);
  await expect(nav.getByRole('link', { name: 'Workflows' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Team' })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Audit Logs' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeVisible();
  for (const name of ['Open builder', 'Edit draft']) await expect(page.getByRole('link', { name })).toHaveCount(0);
  for (const name of ['Duplicate', 'Archive', 'Details']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);

  await page.goto(`/workflows/${workflowId}/builder`);
  await expect(page.getByText('You do not have access to this page')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Publish' })).toHaveCount(0);
  await page.context().close();
});

test('Rejection path: initiator cannot decide; second Owner rejects with a reason → FAILED', async ({ browser }) => {
  const owner = await pageFor(browser, 'owner');
  await owner.goto(`/workflows/${workflowId}`);
  await owner.getByRole('button', { name: 'Run', exact: true }).click();
  await owner.getByRole('dialog', { name: `Run ${workflowName}` }).getByRole('button', { name: 'Start execution' }).click();
  await expect(owner).toHaveURL(/\/executions\/[0-9a-f-]{36}$/);
  const executionId = executionIdFromUrl(owner.url());
  await expectExecutionStatus(owner, 'Waiting for approval');

  // ADR-009: the Owner who started it sees the decision disabled with the reason.
  await owner.getByRole('link', { name: 'Review approval' }).click();
  const approvalUrl = owner.url();
  await expect(owner.getByText('You started this execution; another Owner must decide.').first()).toBeVisible();
  await expect(owner.getByRole('button', { name: 'Approve step' })).toBeDisabled();

  const approver = await pageFor(browser, 'approver');
  await approver.goto(approvalUrl);
  await approver.getByRole('radio', { name: 'Reject' }).click();
  await approver.getByRole('button', { name: 'Reject step' }).click();
  await expect(approver.getByText('A rejection reason is required')).toBeVisible();
  await approver.getByLabel('Rejection reason').fill('e2e-ui rejection: wrong target');
  await approver.getByRole('button', { name: 'Reject step' }).click();
  await expect(approver.getByText(/Approval rejected/)).toBeVisible();
  await approver.context().close();

  await owner.goto(`/executions/${executionId}`);
  await expectExecutionStatus(owner, 'Failed');
  await expect(owner.getByText('Failure: APPROVAL_REJECTED')).toBeVisible();
  const deploy = owner.getByRole('list', { name: 'Execution steps' }).getByRole('listitem').filter({ hasText: 'Simulated deployment' });
  await expect(deploy).not.toContainText('Succeeded');
  await owner.context().close();
});
