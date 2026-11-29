import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { request, type APIRequestContext } from '@playwright/test';
import { API, AUTH_DIR, BASE_URL, requireEnv, statePath, type Role, type RunInfo } from './support';

/**
 * Creates this run's users through the API (setup only; the journeys themselves use the UI):
 * a second Owner (approver) and an Operator, both prefixed "e2e-ui-<run>". Saves one
 * storageState per role. Nothing is ever deleted. Credentials come from the environment only.
 */
async function login(email: string, password: string): Promise<{ ctx: APIRequestContext; csrf: string }> {
  const ctx = await request.newContext({ baseURL: BASE_URL });
  const csrfRes = await ctx.get(`${API}/auth/csrf`);
  if (!csrfRes.ok()) throw new Error(`GET /auth/csrf failed: ${csrfRes.status()}`);
  const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
  const res = await ctx.post(`${API}/auth/login`, { data: { email, password }, headers: { 'x-csrf-token': csrfToken } });
  // Never include the response body or credentials in errors.
  if (res.status() !== 200) throw new Error(`Login failed with status ${res.status()}`);
  return { ctx, csrf: csrfToken };
}

/** Reuses the saved Owner session when it is still valid, so repeated runs do not log in again. */
async function reuseOwnerSession(): Promise<{ ctx: APIRequestContext; csrf: string } | null> {
  if (!existsSync(statePath('owner'))) return null;
  const ctx = await request.newContext({ baseURL: BASE_URL, storageState: statePath('owner') });
  const me = await ctx.get(`${API}/auth/me`);
  const body = me.ok() ? ((await me.json()) as { role?: string }) : null;
  if (body?.role !== 'OWNER') {
    await ctx.dispose();
    return null;
  }
  const { csrfToken } = (await (await ctx.get(`${API}/auth/csrf`)).json()) as { csrfToken: string };
  return { ctx, csrf: csrfToken };
}

async function save(ctx: APIRequestContext, role: Role) {
  await ctx.storageState({ path: statePath(role) });
  await ctx.dispose();
}

export default async function globalSetup() {
  const ownerEmail = requireEnv('BOOTSTRAP_OWNER_EMAIL');
  const ownerPassword = requireEnv('BOOTSTRAP_OWNER_PASSWORD');
  // Password for users this run creates. Falls back to a random per-run value (kept in memory only).
  const memberPassword = process.env.E2E_OPERATOR_PASSWORD || `${randomBytes(18).toString('base64url')}Aa1!`;

  mkdirSync(AUTH_DIR, { recursive: true });
  const run = randomUUID().slice(0, 8);
  const info: RunInfo = { run, approverName: `e2e-ui-${run} Approver`, operatorName: `e2e-ui-${run} Operator` };

  const owner = (await reuseOwnerSession()) ?? (await login(ownerEmail, ownerPassword));
  const health = await owner.ctx.get(`${API}/system/health`);
  const healthBody = (await health.json()) as { status: string };
  if (healthBody.status !== 'healthy') throw new Error(`Stack is not healthy (status ${healthBody.status}); start all services first`);

  const members: Array<{ role: 'OWNER' | 'OPERATOR'; email: string; name: string; key: Role }> = [
    { role: 'OWNER', email: `e2e-ui-${run}-approver@forgeops.local`, name: info.approverName, key: 'approver' },
    { role: 'OPERATOR', email: `e2e-ui-${run}-operator@forgeops.local`, name: info.operatorName, key: 'operator' },
  ];
  for (const m of members) {
    const res = await owner.ctx.post(`${API}/members`, {
      data: { email: m.email, displayName: m.name, role: m.role, initialPassword: memberPassword },
      headers: { 'x-csrf-token': owner.csrf },
    });
    if (res.status() !== 201) throw new Error(`Creating ${m.key} failed with status ${res.status()}`);
  }
  await save(owner.ctx, 'owner');
  for (const m of members) {
    const s = await login(m.email, memberPassword);
    await save(s.ctx, m.key);
  }
  // A separate Operator session for the logout test, so the shared one stays valid.
  const extra = await login(members[1]!.email, memberPassword);
  await save(extra.ctx, 'operator-logout');
  writeFileSync(`${AUTH_DIR}run.json`, JSON.stringify(info, null, 2));
  // The UI login test signs in as this run's second Owner rather than the bootstrap Owner, so
  // repeated runs do not exhaust the bootstrap account's login rate limit. Workers inherit
  // process.env from the main process; the value is never written to disk or printed.
  process.env.E2E_UI_APPROVER_EMAIL = members[0]!.email;
  process.env.E2E_UI_MEMBER_PASSWORD = memberPassword;
}
