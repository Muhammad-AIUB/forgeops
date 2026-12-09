import { expect, test } from '@playwright/test';
import { API, mainNav, pageFor, requireEnv } from './support';

test.describe('authentication', () => {
  test('1 · Owner login: wrong password shows a generic error; correct password opens the app', async ({ page }) => {
    // This run's second Owner (created in global setup); see global-setup.ts for why.
    const email = requireEnv('E2E_UI_APPROVER_EMAIL');
    await page.goto('/workflows');
    await expect(page).toHaveURL(/\/login\?next=%2Fworkflows$/);

    await page.getByLabel('Email').fill(email);
    await page.getByRole('textbox', { name: 'Password', exact: true }).fill(`not-the-password-${Date.now()}`);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('Invalid email or password.')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Password', exact: true })).toHaveValue('');

    await page.getByRole('textbox', { name: 'Password', exact: true }).fill(requireEnv('E2E_UI_MEMBER_PASSWORD'));
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/workflows$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible();
    await expect(mainNav(page).getByRole('link', { name: 'Team' })).toBeVisible();
    await expect(mainNav(page).getByRole('link', { name: 'Audit Logs' })).toBeVisible();
  });

  test('logout ends the session', async ({ browser }) => {
    const page = await pageFor(browser, 'operator-logout');
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();

    await page.getByRole('button', { name: /^User menu for / }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);

    // The old session no longer works.
    expect((await page.request.get(`${API}/auth/me`)).status()).toBe(401);
    await page.goto('/executions');
    await expect(page).toHaveURL(/\/login\?next=%2Fexecutions$/);
    await page.context().close();
  });
});

test.describe('14 · unauthorized actions are blocked', () => {
  test('Operator gets the access message on /team and /audit and 403 from Owner-only APIs', async ({ browser }) => {
    const page = await pageFor(browser, 'operator');
    for (const path of ['/team', '/audit']) {
      await page.goto(path);
      await expect(page.getByText('You do not have access to this page')).toBeVisible();
    }
    await expect(mainNav(page).getByRole('link', { name: 'Team' })).toHaveCount(0);

    // The server enforces permissions regardless of the UI.
    expect((await page.request.get(`${API}/audit-events`)).status()).toBe(403);
    expect((await page.request.get(`${API}/members`)).status()).toBe(403);
    const csrf = ((await (await page.request.get(`${API}/auth/csrf`)).json()) as { csrfToken: string }).csrfToken;
    const create = await page.request.post(`${API}/projects`, {
      data: { name: 'e2e-ui forbidden', slug: `e2e-ui-forbidden-${Date.now()}` },
      headers: { 'x-csrf-token': csrf },
    });
    expect(create.status()).toBe(403);
    await page.context().close();
  });
});
