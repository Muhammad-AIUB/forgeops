import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type APIResponse, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { API, BASE_URL, mainNav } from './support';

/**
 * Account journeys through the real UI and API (ADR-026, ADR-027): self-service sign-up with a personal workspace,
 * joining a team through an invitation link, role limits, isolation between workspaces, and switching accounts in
 * one browser. Nothing is mocked.
 *
 * The file needs only the web app, the API and PostgreSQL: it creates its own accounts through the sign-up page and
 * does not use the sessions that global setup saves, so it also runs without Temporal and the workers
 * (`npm run e2e:accounts`). Accounts are unique per run ("e2e-acct-<run>-…"); the password is random and stays in
 * memory. State flows from one test to the next, so the file runs serially.
 *
 * Sign-ups and logins share the login rate limits (20 per minute per IP by default); this file sends three sign-up
 * requests (one is refused) and four logins.
 */
test.describe.configure({ mode: 'serial' });

const run = randomUUID().slice(0, 8);
const password = `${randomBytes(18).toString('base64url')}Aa1!`;
const UUID = '[0-9a-f-]{36}';

interface Account {
  email: string;
  name: string;
}
const alice: Account = { email: `e2e-acct-${run}-alice@forgeops.local`, name: `e2e-acct-${run} Alice` };
const bob: Account = { email: `e2e-acct-${run}-bob@forgeops.local`, name: `e2e-acct-${run} Bob` };
const carol: Account = { email: `e2e-acct-${run}-carol@forgeops.local`, name: `e2e-acct-${run} Carol` };
const aliceWorkspace = `${alice.name}'s workspace`;
const carolWorkspace = `e2e-acct-${run} Carol Co`;
const aliceProject = `e2e-acct-${run} Alice Project`;
const carolProject = `e2e-acct-${run} Carol Project`;

interface Me {
  id: string;
  email: string;
  role: 'OWNER' | 'OPERATOR';
  workspace: { id: string; name: string };
}
interface Named {
  id: string;
  name: string;
}
interface MemberRow {
  id: string;
  email: string;
  role: string;
  active: boolean;
}

let aliceCtx: BrowserContext;
let bobCtx: BrowserContext;
let carolCtx: BrowserContext;
let aliceMe: Me;
let carolMe: Me;
let aliceProjectId = '';
let carolProjectId = '';
let inviteLink = '';
/** Alice's project exactly as the API returned it before anyone else joined or signed up. */
let aliceProjectBefore: unknown;

function newContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ baseURL: BASE_URL });
}

async function json<T>(res: APIResponse): Promise<T> {
  return (await res.json()) as T;
}

/** GET as the account signed in to this page's browser context (same cookies as the UI). */
async function apiGet<T>(page: Page, path: string): Promise<T> {
  const res = await page.request.get(`${API}${path}`);
  expect(res.status(), `GET ${path}`).toBe(200);
  return json<T>(res);
}

async function status(page: Page, path: string): Promise<number> {
  return (await page.request.get(`${API}${path}`)).status();
}

async function post(page: Page, path: string, data?: unknown): Promise<APIResponse> {
  const { csrfToken } = await json<{ csrfToken: string }>(await page.request.get(`${API}/auth/csrf`));
  return page.request.post(`${API}${path}`, { data, headers: { 'x-csrf-token': csrfToken } });
}

async function projects(page: Page): Promise<Named[]> {
  return (await apiGet<{ items: Named[] }>(page, '/projects?pageSize=100')).items;
}

async function members(page: Page): Promise<MemberRow[]> {
  return (await apiGet<{ items: MemberRow[] }>(page, '/members?pageSize=100')).items;
}

async function signUp(page: Page, account: Account, workspaceName?: string) {
  await page.goto('/login');
  await page.getByRole('link', { name: 'Create an account' }).click();
  // The URL changes before the new page renders; wait for the form itself so nothing is typed into the old one.
  await expect(page.getByRole('heading', { level: 1, name: 'Create your account' })).toBeVisible();
  await page.getByLabel('Email').fill(account.email);
  await page.getByLabel('Display name').fill(account.name);
  if (workspaceName) await page.getByLabel('Workspace name').fill(workspaceName);
  await page.getByRole('textbox', { name: 'Password', exact: true }).fill(password);
  await page.getByLabel('Confirm password').fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/localhost:5173\/$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
}

/** Fills the sign-in form on the page that is already open at /login. */
async function signIn(page: Page, account: Account) {
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeVisible();
  await page.getByLabel('Email').fill(account.email);
  await page.getByRole('textbox', { name: 'Password', exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: `User menu for ${account.name}` })).toBeVisible();
}

async function signOut(page: Page, account: Account) {
  await page.getByRole('button', { name: `User menu for ${account.name}` }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login$/);
}

/** The Team page's member row for this account (name and email in one cell). */
function memberCell(page: Page, account: Account) {
  return page.getByRole('cell').filter({ hasText: account.name }).filter({ hasText: account.email });
}

/** The user menu names the account and its workspace. */
async function expectIdentity(page: Page, account: Account, workspaceName: string) {
  await page.getByRole('button', { name: `User menu for ${account.name}` }).click();
  const menu = page.getByRole('menu');
  await expect(menu.getByText(account.email)).toBeVisible();
  await expect(menu.getByText(workspaceName, { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
}

async function createProject(page: Page, name: string): Promise<string> {
  await mainNav(page).getByRole('link', { name: 'Projects' }).click();
  await page.getByRole('link', { name: 'New project' }).first().click();
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Description').fill('Created by the account E2E suite');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${UUID}$`));
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  return new RegExp(`/projects/(${UUID})$`).exec(page.url())![1]!;
}

test.afterAll(async () => {
  // Safe cleanup: end the sessions this run opened. Rows are never deleted (the audit trail is append-only and
  // workspaces have no delete); every name carries the run id, so runs never collide.
  for (const ctx of [aliceCtx, bobCtx, carolCtx]) {
    if (!ctx) continue;
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await post(page, '/auth/logout').catch(() => undefined);
    await ctx.close();
  }
});

test.describe('individual account', () => {
  test('sign-up creates one personal workspace with the new user as its only Owner', async ({ browser }) => {
    aliceCtx = await newContext(browser);
    const page = await aliceCtx.newPage();

    // Nothing is reachable before the account exists.
    expect(await status(page, '/auth/me')).toBe(401);
    await signUp(page, alice);

    aliceMe = await apiGet<Me>(page, '/auth/me');
    expect(aliceMe).toMatchObject({ email: alice.email, role: 'OWNER', workspace: { name: aliceWorkspace } });
    await expectIdentity(page, alice, aliceWorkspace);

    // The workspace is new and empty: one member (the new Owner), no projects, no invitations.
    expect(await members(page)).toEqual([expect.objectContaining({ email: alice.email, role: 'OWNER', active: true })]);
    expect(await projects(page)).toEqual([]);
    expect((await apiGet<{ items: unknown[] }>(page, '/members/invitations')).items).toEqual([]);

    // Exactly one workspace was created for this account.
    const created = await apiGet<{ items: Array<{ targetId: string }> }>(page, '/audit-events?action=workspace.created');
    expect(created.items.map((e) => e.targetId)).toEqual([aliceMe.workspace.id]);

    // The same email cannot sign up again, and the attempt creates nothing.
    const second = await newContext(browser);
    const again = await post(await second.newPage(), '/auth/signup', { email: alice.email, displayName: 'Someone Else', password });
    expect(again.status()).toBe(409);
    expect((await json<{ code: string }>(again)).code).toBe('EMAIL_TAKEN');
    await second.close();
    expect(await members(page)).toHaveLength(1);
  });

  test('the Owner creates a project that belongs to the workspace and survives reload and navigation', async () => {
    const page = aliceCtx.pages()[0]!;
    aliceProjectId = await createProject(page, aliceProject);
    expect(await projects(page)).toEqual([expect.objectContaining({ id: aliceProjectId, name: aliceProject })]);
    aliceProjectBefore = await apiGet(page, `/projects/${aliceProjectId}`);

    // A full reload keeps the session and the project.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: aliceProject })).toBeVisible();

    // Moving between pages keeps the same account and data.
    await mainNav(page).getByRole('link', { name: 'Workflows' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible();
    await mainNav(page).getByRole('link', { name: 'Team' }).click();
    await expect(memberCell(page, alice)).toBeVisible();
    await mainNav(page).getByRole('link', { name: 'Projects' }).click();
    await expect(page.getByRole('link', { name: aliceProject })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('heading', { level: 1, name: 'Team' })).toBeVisible();
    await expectIdentity(page, alice, aliceWorkspace);
  });

  test('after signing out and in again the same workspace and project are there', async () => {
    const page = aliceCtx.pages()[0]!;
    await signOut(page, alice);
    expect(await status(page, '/auth/me')).toBe(401);
    expect(await status(page, `/projects/${aliceProjectId}`)).toBe(401);
    await page.goto(`/projects/${aliceProjectId}`);
    await expect(page).toHaveURL(/\/login\?next=/);

    await signIn(page, alice);
    // Back where the user was going, in the same workspace.
    await expect(page).toHaveURL(new RegExp(`/projects/${aliceProjectId}$`));
    await expect(page.getByRole('heading', { level: 1, name: aliceProject })).toBeVisible();
    expect((await apiGet<Me>(page, '/auth/me')).workspace).toEqual(aliceMe.workspace);
    expect(await projects(page)).toEqual([expect.objectContaining({ id: aliceProjectId })]);
  });
});

test.describe('team invitation', () => {
  test('the Owner invites a teammate and gets a one-time link', async () => {
    const page = aliceCtx.pages()[0]!;
    await mainNav(page).getByRole('link', { name: 'Team' }).click();
    await page.getByRole('button', { name: 'Invite member' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Invite member' });
    await dialog.getByLabel('Email').fill(bob.email);
    await dialog.getByLabel('Role').selectOption('OPERATOR');
    await dialog.getByRole('button', { name: 'Create invitation' }).click();

    const created = page.getByRole('dialog', { name: 'Invitation created' });
    inviteLink = await created.getByLabel('Invitation link').inputValue();
    expect(inviteLink).toMatch(/^http:\/\/localhost:5173\/invite#token=[A-Za-z0-9_-]{43}$/);
    await created.getByRole('button', { name: 'Done' }).click();
    await expect(created).toBeHidden();

    // Pending, and the invitee is not a member yet.
    const invitations = await apiGet<{ items: Array<{ email: string; status: string; role: string }> }>(page, '/members/invitations');
    expect(invitations.items).toEqual([expect.objectContaining({ email: bob.email, status: 'PENDING', role: 'OPERATOR' })]);
    expect(await members(page)).toHaveLength(1);
  });

  test('the invitee accepts the link and joins the inviting workspace with the invited role', async ({ browser }) => {
    bobCtx = await newContext(browser);
    const page = await bobCtx.newPage();
    await page.goto(inviteLink);

    // The token leaves the address bar before anything renders.
    await expect(page.getByRole('heading', { level: 1, name: 'Accept your invitation' })).toBeVisible();
    expect(page.url()).toBe(`${BASE_URL}/invite`);
    await expect(page.getByLabel('Email')).toHaveValue(bob.email);
    await expect(page.getByLabel('Email')).not.toBeEditable();
    await expect(page.getByText('Role: Operator')).toBeVisible();

    await page.getByLabel('Display name').fill(bob.name);
    await page.getByRole('textbox', { name: 'Password', exact: true }).fill(password);
    await page.getByLabel('Confirm password').fill(password);
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Your account is ready' })).toBeVisible();

    // Accepting creates the account but no session.
    expect(await status(page, '/auth/me')).toBe(401);
    await page.getByRole('button', { name: 'Continue to sign in' }).click();
    await expect(page.getByLabel('Email')).toHaveValue(bob.email);
    await signIn(page, bob);

    // Same workspace as the inviting Owner, with the role the invitation carried.
    const me = await apiGet<Me>(page, '/auth/me');
    expect(me).toMatchObject({ email: bob.email, role: 'OPERATOR', workspace: aliceMe.workspace });
    await expectIdentity(page, bob, aliceWorkspace);
  });

  test('the link works once: opening it again shows it as not valid', async ({ browser }) => {
    const ctx = await newContext(browser);
    const page = await ctx.newPage();
    await page.goto(inviteLink);
    await expect(page.getByRole('heading', { level: 1, name: 'Invitation link not valid' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create account' })).toHaveCount(0);
    await ctx.close();
  });

  test('the Operator sees the workspace data but only what the role permits', async () => {
    const page = bobCtx.pages()[0]!;

    // Reads the team's project.
    await mainNav(page).getByRole('link', { name: 'Projects' }).click();
    await page.getByRole('link', { name: aliceProject }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${aliceProjectId}$`));
    await expect(page.getByRole('heading', { level: 1, name: aliceProject })).toBeVisible();
    expect(await projects(page)).toEqual([expect.objectContaining({ id: aliceProjectId })]);

    // No management in the UI…
    await mainNav(page).getByRole('link', { name: 'Projects' }).click();
    await expect(page.getByRole('link', { name: 'New project' })).toHaveCount(0);
    await expect(mainNav(page).getByRole('link', { name: 'Team' })).toHaveCount(0);
    await expect(mainNav(page).getByRole('link', { name: 'Audit Logs' })).toHaveCount(0);
    for (const path of ['/team', '/audit', '/projects/new']) {
      await page.goto(path);
      await expect(page.getByText('You do not have access to this page')).toBeVisible();
    }

    // …and none on the server.
    expect(await status(page, '/members')).toBe(403);
    expect(await status(page, '/members/invitations')).toBe(403);
    expect(await status(page, '/audit-events')).toBe(403);
    const forbidden = [
      await post(page, '/projects', { name: 'e2e-acct forbidden', slug: `e2e-acct-forbidden-${run}` }),
      await post(page, `/projects/${aliceProjectId}/archive`),
      await post(page, '/members/invitations', { email: `e2e-acct-${run}-nobody@forgeops.local`, role: 'OWNER' }),
      await post(page, `/members/${aliceMe.id}/deactivate`),
    ];
    expect(forbidden.map((r) => r.status())).toEqual([403, 403, 403, 403]);
  });

  test("the Owner's workspace is unchanged apart from the new member", async () => {
    const page = aliceCtx.pages()[0]!;
    expect(await apiGet(page, `/projects/${aliceProjectId}`)).toEqual(aliceProjectBefore);
    expect(await projects(page)).toHaveLength(1);
    expect((await apiGet<Me>(page, '/auth/me')).workspace).toEqual(aliceMe.workspace);

    const team = await members(page);
    expect(team.map((m) => [m.email, m.role, m.active]).sort()).toEqual(
      [
        [alice.email, 'OWNER', true],
        [bob.email, 'OPERATOR', true],
      ].sort(),
    );
    const invitations = await apiGet<{ items: Array<{ email: string; status: string }> }>(page, '/members/invitations');
    expect(invitations.items).toEqual([expect.objectContaining({ email: bob.email, status: 'ACCEPTED' })]);

    // The Team page shows the new member after a reload.
    await page.goto('/team');
    await expect(memberCell(page, bob)).toBeVisible();
  });
});

test.describe('workspace isolation', () => {
  test('a second sign-up gets its own separate workspace', async ({ browser }) => {
    carolCtx = await newContext(browser);
    const page = await carolCtx.newPage();
    await signUp(page, carol, carolWorkspace);
    carolMe = await apiGet<Me>(page, '/auth/me');
    expect(carolMe).toMatchObject({ role: 'OWNER', workspace: { name: carolWorkspace } });
    expect(carolMe.workspace.id).not.toBe(aliceMe.workspace.id);

    // A new workspace starts empty: it holds nothing of the first one.
    expect(await projects(page)).toEqual([]);
    expect((await members(page)).map((m) => m.email)).toEqual([carol.email]);
    carolProjectId = await createProject(page, carolProject);
  });

  test("neither workspace can read or change the other's resources", async () => {
    const carolPage = carolCtx.pages()[0]!;
    const bobPage = bobCtx.pages()[0]!;
    const alicePage = aliceCtx.pages()[0]!;
    const bobId = (await members(alicePage)).find((m) => m.email === bob.email)!.id;
    const invitationId = (await apiGet<{ items: Array<{ id: string }> }>(alicePage, '/members/invitations')).items[0]!.id;

    // Another workspace's resource answers exactly like a missing one.
    expect(await status(carolPage, `/projects/${aliceProjectId}`)).toBe(404);
    expect(await status(bobPage, `/projects/${carolProjectId}`)).toBe(404);
    expect(await status(alicePage, `/projects/${carolProjectId}`)).toBe(404);
    const writes = [
      await post(carolPage, `/projects/${aliceProjectId}/archive`),
      await post(carolPage, `/members/${bobId}/deactivate`),
      await post(carolPage, `/members/${aliceMe.id}/deactivate`),
      await post(carolPage, `/members/invitations/${invitationId}/revoke`),
      await post(alicePage, `/projects/${carolProjectId}/archive`),
    ];
    expect(writes.map((r) => r.status())).toEqual([404, 404, 404, 404, 404]);

    // Lists hold only the caller's workspace.
    expect((await projects(carolPage)).map((p) => p.name)).toEqual([carolProject]);
    expect((await projects(bobPage)).map((p) => p.name)).toEqual([aliceProject]);
    expect((await projects(alicePage)).map((p) => p.name)).toEqual([aliceProject]);
    expect((await members(carolPage)).map((m) => m.email)).toEqual([carol.email]);
    expect((await apiGet<{ items: unknown[] }>(carolPage, '/members/invitations')).items).toEqual([]);
    const carolAudit = await apiGet<{ items: Array<{ actor: { id: string } | null }> }>(carolPage, '/audit-events?pageSize=100');
    expect(carolAudit.items.length).toBeGreaterThan(0);
    for (const event of carolAudit.items) expect(event.actor?.id ?? carolMe.id).toBe(carolMe.id);

    // The UI shows a foreign project as not found, and never lists it.
    await bobPage.goto(`/projects/${carolProjectId}`);
    await expect(bobPage.getByText('Project was not found')).toBeVisible();
    await expect(bobPage.getByText(carolProject)).toHaveCount(0);
    await bobPage.goto('/projects');
    await expect(bobPage.getByRole('link', { name: aliceProject })).toBeVisible();
    await expect(bobPage.getByText(carolProject)).toHaveCount(0);

    // Nothing above changed the first workspace.
    expect(await apiGet(alicePage, `/projects/${aliceProjectId}`)).toEqual(aliceProjectBefore);
    expect(await members(alicePage)).toHaveLength(2);
  });

  test('an account cannot be invited into a second workspace, and the Owner is told why', async () => {
    const page = aliceCtx.pages()[0]!;
    await page.goto('/team');
    await page.getByRole('button', { name: 'Invite member' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Invite member' });
    await dialog.getByLabel('Email').fill(carol.email);
    await dialog.getByRole('button', { name: 'Create invitation' }).click();

    // One workspace per account (ADR-027). Carol is not on Alice's Team page, so the message must not send the
    // Owner there to "reactivate" her.
    await expect(dialog.getByText('An account with this email already exists')).toBeVisible();
    await expect(dialog.getByText(/belongs to another workspace cannot be invited/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    const invitations = await apiGet<{ items: Array<{ email: string }> }>(page, '/members/invitations');
    expect(invitations.items.map((i) => i.email)).toEqual([bob.email]);
    expect((await apiGet<Me>(carolCtx.pages()[0]!, '/auth/me')).workspace).toEqual(carolMe.workspace);
  });
});

test.describe('account switching in one browser', () => {
  /** Opens two tabs of one browser (one cookie jar), both signed in as Alice and showing her project list. */
  async function twoTabsAsAlice(browser: Browser): Promise<{ ctx: BrowserContext; first: Page; second: Page }> {
    const ctx = await browser.newContext({ baseURL: BASE_URL, storageState: await aliceCtx.storageState() });
    const first = await ctx.newPage();
    const second = await ctx.newPage();
    for (const page of [first, second]) {
      await page.goto('/projects');
      await expect(page.getByRole('link', { name: aliceProject })).toBeVisible();
    }
    return { ctx, first, second };
  }

  test('signing out and in as another account in the same tab shows only the new account', async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: BASE_URL, storageState: await carolCtx.storageState() });
    const page = await ctx.newPage();
    // Load several of Carol's pages into the cache first.
    await page.goto('/');
    await mainNav(page).getByRole('link', { name: 'Team' }).click();
    await expect(memberCell(page, carol)).toBeVisible();
    await mainNav(page).getByRole('link', { name: 'Projects' }).click();
    await expect(page.getByRole('link', { name: carolProject })).toBeVisible();

    // Sign out with a login as Bob straight after, without reloading: the SPA keeps running.
    // (Carol's shared session ends here; later tests do not use it.)
    await signOut(page, carol);
    await expect(page.getByText(carolProject)).toHaveCount(0);
    await signIn(page, bob);
    await expectIdentity(page, bob, aliceWorkspace);

    await mainNav(page).getByRole('link', { name: 'Projects' }).click();
    await expect(page.getByRole('link', { name: aliceProject })).toBeVisible();
    await expect(page.getByText(carolProject)).toHaveCount(0);
    // Bob is an Operator: Carol's Owner pages did not come along either.
    await expect(mainNav(page).getByRole('link', { name: 'Team' })).toHaveCount(0);
    await page.goBack();
    await expect(page.getByText(carolProject)).toHaveCount(0);
    await expect(page.getByText(carol.email)).toHaveCount(0);

    // Every request is answered for the signed-in account's workspace.
    expect((await apiGet<Me>(page, '/auth/me')).workspace).toEqual(aliceMe.workspace);
    expect(await status(page, `/projects/${carolProjectId}`)).toBe(404);
    await post(page, '/auth/logout');
    await ctx.close();
  });

  test("another tab that switches account never leaves the first tab showing the old account's data", async ({ browser }) => {
    const { ctx, first, second } = await twoTabsAsAlice(browser);

    // Carol's first session was ended by the previous test; sign her in again in the second tab.
    // Signing out in the second tab ends the first tab's session too: it leaves Alice's list without being touched.
    await signOut(second, alice);
    await expect(first).toHaveURL(/\/login$/);
    await expect(first.getByText(aliceProject)).toHaveCount(0);
    await signIn(second, carol);
    await expectIdentity(second, carol, carolWorkspace);
    await mainNav(second).getByRole('link', { name: 'Projects' }).click();
    await expect(second.getByRole('link', { name: carolProject })).toBeVisible();
    await expect(second.getByText(aliceProject)).toHaveCount(0);

    // The first tab had Alice's list on screen and in its cache, and now carries Carol's cookie. Without a reload,
    // a click or a focus change it becomes Carol's tab (on the dashboard): her name, her data, nothing of Alice's.
    await expect(first.getByRole('button', { name: `User menu for ${carol.name}` })).toBeVisible();
    await expect(first.getByRole('button', { name: `User menu for ${alice.name}` })).toHaveCount(0);
    await expect(first.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
    await mainNav(first).getByRole('link', { name: 'Projects' }).click();
    await expect(first.getByRole('link', { name: carolProject })).toBeVisible();
    await expect(first.getByText(aliceProject)).toHaveCount(0);
    await expectIdentity(first, carol, carolWorkspace);
    // Working on in it stays Carol's.
    await mainNav(first).getByRole('link', { name: 'Team' }).click();
    await expect(memberCell(first, carol)).toBeVisible();
    await expect(first.getByText(alice.email)).toHaveCount(0);
    await expect(first.getByText(bob.email)).toHaveCount(0);

    // Alice's project page, still in this tab's history, is not readable as Carol.
    await first.goto(`/projects/${aliceProjectId}`);
    await expect(first.getByText('Project was not found')).toBeVisible();
    await expect(first.getByText(aliceProject)).toHaveCount(0);
    expect((await apiGet<Me>(first, '/auth/me')).workspace).toEqual(carolMe.workspace);

    // Signing out in one tab ends the other tab too, and it shows nothing of the account.
    await first.goto('/projects');
    await expect(first.getByRole('link', { name: carolProject })).toBeVisible();
    await signOut(second, carol);
    await expect(first).toHaveURL(/\/login$/);
    await expect(first.getByText(carolProject)).toHaveCount(0);
    expect(await status(first, '/projects')).toBe(401);
    await ctx.close();
  });
});
