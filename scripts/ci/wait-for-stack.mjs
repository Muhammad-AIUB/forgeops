#!/usr/bin/env node
/**
 * CI helper: waits until the locally started ForgeOps stack reports itself healthy, so the smoke test and
 * the browser E2E suite do not race the Control Plane Worker's Temporal pollers coming up.
 *
 * Usage (repository root, stack starting in the background):
 *   node --env-file=apps/api/.env scripts/ci/wait-for-stack.mjs
 *
 * 1. Polls the public liveness probes (API /api/v1/health, Worker Runtime /healthz, Vite dev server).
 * 2. Logs in once as the bootstrap Owner and polls the authenticated /system/health until "healthy".
 * Prints component names and statuses only; never prints credentials, cookies or response bodies.
 * Exits non-zero on timeout. Local / CI stacks only: never point it at a shared or production deployment.
 */
const API = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3000/api/v1';
const RUNTIME = process.env.WORKER_RUNTIME_URL ?? 'http://127.0.0.1:4100';
const WEB = process.env.WAIT_WEB_URL ?? 'http://localhost:5173';
const TIMEOUT_MS = Number(process.env.WAIT_TIMEOUT_MS ?? 180_000);
const deadline = Date.now() + TIMEOUT_MS;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Every request has its own timeout, so a hung connection cannot outlive the overall deadline.
const REQUEST_TIMEOUT_MS = 10_000;
const fetch = (url, init = {}) => globalThis.fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

async function waitOk(label, url) {
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        console.log(`ready: ${label}`);
        return;
      }
    } catch {
      // not listening yet
    }
    await sleep(1_000);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitHealthy() {
  const email = process.env.BOOTSTRAP_OWNER_EMAIL;
  const password = process.env.BOOTSTRAP_OWNER_PASSWORD;
  if (!email || !password) throw new Error('Missing BOOTSTRAP_OWNER_EMAIL or BOOTSTRAP_OWNER_PASSWORD');

  const cookies = new Map();
  const cookieHeader = () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  const keep = (res) => {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
  };
  const csrfRes = await fetch(`${API}/auth/csrf`);
  keep(csrfRes);
  const { csrfToken } = await csrfRes.json();
  const login = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, Cookie: cookieHeader() },
    body: JSON.stringify({ email, password }),
  });
  keep(login);
  if (login.status !== 200) throw new Error(`Owner login failed with status ${login.status}`);

  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${API}/system/health`, { headers: { Cookie: cookieHeader() } });
      if (res.ok) {
        const body = await res.json();
        const summary = `${body.status} ${body.components.map((c) => `${c.name}=${c.status}`).join(' ')}`;
        if (summary !== last) console.log(`system health: ${summary}`);
        last = summary;
        if (body.status === 'healthy') return;
      }
    } catch {
      // transient error or timeout; retry until the deadline
    }
    await sleep(2_000);
  }
  throw new Error(`timed out waiting for a healthy stack (last: ${last || 'no response'})`);
}

try {
  await waitOk('API liveness', `${API}/health`);
  await waitOk('Worker Runtime liveness', `${RUNTIME}/healthz`);
  await waitOk('web dev server', WEB);
  await waitHealthy();
  console.log('stack is healthy');
} catch (err) {
  console.error(`wait-for-stack: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
