#!/usr/bin/env node
/**
 * End-to-end smoke test against a fully running local stack:
 * API (:3000) → Temporal dev server → Control Plane Worker → Worker Runtime (:4100) → PostgreSQL.
 *
 * Usage (from the repository root, with the stack running):
 *   node --env-file=apps/api/.env scripts/e2e-smoke.mjs
 * Needs BOOTSTRAP_OWNER_EMAIL / BOOTSTRAP_OWNER_PASSWORD (the seeded Owner) and E2E_OPERATOR_PASSWORD.
 * It creates its own users, project and workflows (names prefixed "e2e-") and never deletes anything.
 * Local development only: never point it at a shared or production deployment.
 */
import { randomUUID } from 'node:crypto';

const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3000/api/v1';
const OWNER_EMAIL = process.env.BOOTSTRAP_OWNER_EMAIL;
const OWNER_PASSWORD = process.env.BOOTSTRAP_OWNER_PASSWORD;
const OTHER_PASSWORD = process.env.E2E_OPERATOR_PASSWORD;
if (!OWNER_EMAIL || !OWNER_PASSWORD || !OTHER_PASSWORD) {
  console.error('Missing BOOTSTRAP_OWNER_EMAIL, BOOTSTRAP_OWNER_PASSWORD or E2E_OPERATOR_PASSWORD');
  process.exit(2);
}

const run = randomUUID().slice(0, 8);
let failures = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures++;
};

class Client {
  cookies = new Map();
  csrf = '';
  async req(method, path, body, headers = {}) {
    const h = { ...headers, Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (method !== 'GET') h['X-CSRF-Token'] = this.csrf;
    const res = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  async login(email, password) {
    this.csrf = (await this.req('GET', '/auth/csrf')).body.csrfToken;
    const r = await this.req('POST', '/auth/login', { email, password });
    if (r.status !== 200) throw new Error(`login ${email} failed: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(client, executionId, predicate, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = (await client.req('GET', `/executions/${executionId}`)).body;
    if (predicate(last)) return last;
    await sleep(500);
  }
  throw new Error(`timed out; last status ${last?.status}`);
}

async function main() {
  const owner = new Client();
  await owner.login(OWNER_EMAIL, OWNER_PASSWORD);

  // Health: every component must be really up before the run.
  const health = (await owner.req('GET', '/system/health')).body;
  console.log('health:', health.status, health.components.map((c) => `${c.name}=${c.status}`).join(' '));
  check(health.status === 'healthy', 'system health is healthy (DB, Temporal, Control Plane Worker, Worker Runtime, registry)');

  // Team: a second Owner (approver) and an Operator (initiator).
  const approverEmail = `e2e-approver-${run}@forgeops.local`;
  const operatorEmail = `e2e-operator-${run}@forgeops.local`;
  check((await owner.req('POST', '/members', { email: approverEmail, displayName: `E2E Approver ${run}`, role: 'OWNER', initialPassword: OTHER_PASSWORD })).status === 201, 'owner creates a second Owner');
  check((await owner.req('POST', '/members', { email: operatorEmail, displayName: `E2E Operator ${run}`, role: 'OPERATOR', initialPassword: OTHER_PASSWORD })).status === 201, 'owner creates an Operator');
  const approver = new Client();
  await approver.login(approverEmail, OTHER_PASSWORD);
  const operator = new Client();
  await operator.login(operatorEmail, OTHER_PASSWORD);

  // Project + workflow with an approval-gated simulated deployment.
  const project = await owner.req('POST', '/projects', { name: `E2E ${run}`, slug: `e2e-${run}`, description: 'End-to-end smoke test' });
  check(project.status === 201, 'create project');
  const wf = await owner.req('POST', '/workflows', { name: `e2e-release-${run}`, description: 'E2E', projectId: project.body.id });
  check(wf.status === 201, 'create workflow');
  const definition = {
    steps: [
      { id: 'announce', name: 'Announce', activityType: 'core.log-message', activityVersion: 1, inputs: { message: `E2E run ${run}`, level: 'info' } },
      { id: 'digest', name: 'Checksum', activityType: 'core.checksum', activityVersion: 1, inputs: { text: 'forgeops' } },
      { id: 'deploy', name: 'Deploy (simulated)', activityType: 'release.simulated-deploy', activityVersion: 1, inputs: { environment: 'staging', version: `v0.0.${run.length}` } },
    ],
  };
  // Draft revisions (optimistic concurrency): every save and publish names the draft revision it saw.
  const loaded = { draftId: wf.body.draft.id, expectedRevision: wf.body.draft.revision };
  const draft = await owner.req('PUT', `/workflows/${wf.body.id}/draft`, { definition, ...loaded });
  check(draft.status === 200 && draft.body.revision === loaded.expectedRevision + 1, 'save draft (revision incremented)');
  const staleSave = await owner.req('PUT', `/workflows/${wf.body.id}/draft`, { definition: { steps: [] }, ...loaded });
  check(
    staleSave.status === 409 && staleSave.body.code === 'DRAFT_REVISION_CONFLICT' && staleSave.body.details?.currentRevision === draft.body.revision,
    'stale draft save rejected (409 DRAFT_REVISION_CONFLICT), nothing overwritten',
  );
  check((await operator.req('PUT', `/workflows/${wf.body.id}/draft`, { definition, ...loaded })).status === 403, 'operator cannot edit workflows (403)');
  const stalePublish = await owner.req('POST', `/workflows/${wf.body.id}/versions`, { draftId: loaded.draftId, expectedRevision: loaded.expectedRevision });
  check(stalePublish.status === 409 && stalePublish.body.code === 'DRAFT_REVISION_CONFLICT', 'stale publish rejected (409 DRAFT_REVISION_CONFLICT)');
  const published = await owner.req('POST', `/workflows/${wf.body.id}/versions`, {
    draftId: draft.body.id,
    expectedRevision: draft.body.revision,
    changeNote: 'e2e',
  });
  check(published.status === 201 && published.body.versionNumber === 1, 'publish version 1 (server-assigned)');

  // Run 1: Operator starts; approval required; Operator cannot approve; second Owner approves.
  const key = randomUUID();
  const start = await operator.req('POST', `/workflows/${wf.body.id}/executions`, { workflowVersionId: published.body.id }, { 'Idempotency-Key': key });
  check(start.status === 202, 'operator starts an execution (202)');
  const again = await operator.req('POST', `/workflows/${wf.body.id}/executions`, { workflowVersionId: published.body.id }, { 'Idempotency-Key': key });
  check(again.status === 202 && again.body.executionId === start.body.executionId, 'same Idempotency-Key returns the same execution');
  const execId = start.body.executionId;
  const waiting = await waitFor(owner, execId, (e) => e.status === 'WAITING_FOR_APPROVAL' || ['FAILED', 'COMPLETED'].includes(e.status));
  check(waiting.status === 'WAITING_FOR_APPROVAL', `execution reaches WAITING_FOR_APPROVAL (was ${waiting.status})`);
  check(waiting.steps[0].status === 'SUCCEEDED' && waiting.steps[1].status === 'SUCCEEDED', 'steps before the gate succeeded');
  check(/^[a-f0-9]{64}$/.test(waiting.steps[1].output?.digest ?? ''), 'checksum output recorded from the Worker Runtime');
  const approvalId = waiting.pendingApprovalId;
  check((await operator.req('POST', `/approvals/${approvalId}/approve`, {})).status === 403, 'operator cannot approve (403)');
  const decided = await approver.req('POST', `/approvals/${approvalId}/approve`, { comment: 'e2e ok' });
  check(decided.status === 200 && decided.body.status === 'APPROVED', 'second Owner approves');
  check((await owner.req('POST', `/approvals/${approvalId}/approve`, {})).status === 409, 'duplicate decision rejected (409)');
  const done = await waitFor(owner, execId, (e) => ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(e.status));
  check(done.status === 'COMPLETED', `execution COMPLETED (was ${done.status}${done.failureReason ? ': ' + done.failureReason : ''})`);
  check(done.steps[2].output?.simulated === true, 'simulated deployment output is marked simulated');
  const logs = (await owner.req('GET', `/executions/${execId}/logs`)).body;
  check(Array.isArray(logs.items) && logs.items.length > 0, `execution logs recorded (${logs.items?.length})`);

  // Run 2: Owner starts and an approver rejects → FAILED, deploy never runs.
  const run2 = await owner.req('POST', `/workflows/${wf.body.id}/executions`, { workflowVersionId: published.body.id }, { 'Idempotency-Key': randomUUID() });
  const w2 = await waitFor(owner, run2.body.executionId, (e) => e.status === 'WAITING_FOR_APPROVAL');
  check((await owner.req('POST', `/approvals/${w2.pendingApprovalId}/approve`, {})).status === 403, 'initiator cannot approve own execution (403, ADR-009)');
  check((await approver.req('POST', `/approvals/${w2.pendingApprovalId}/reject`, { reason: 'e2e rejection' })).status === 200, 'second Owner rejects with a reason');
  const failed = await waitFor(owner, run2.body.executionId, (e) => ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(e.status));
  check(failed.status === 'FAILED' && failed.failureCategory === 'APPROVAL_REJECTED', 'rejection fails the execution (ADR-007)');
  check(failed.steps[2].status !== 'SUCCEEDED', 'rejected step never ran');

  // Run 3: cancel while waiting for approval.
  const run3 = await owner.req('POST', `/workflows/${wf.body.id}/executions`, { workflowVersionId: published.body.id }, { 'Idempotency-Key': randomUUID() });
  await waitFor(owner, run3.body.executionId, (e) => e.status === 'WAITING_FOR_APPROVAL');
  check((await operator.req('POST', `/executions/${run3.body.executionId}/cancel`, {})).status === 403, 'operator cannot cancel (403)');
  check((await owner.req('POST', `/executions/${run3.body.executionId}/cancel`, {})).status === 202, 'owner cancels');
  const cancelled = await waitFor(owner, run3.body.executionId, (e) => ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(e.status));
  check(cancelled.status === 'CANCELLED', `cancelled execution ends CANCELLED (was ${cancelled.status})`);

  // Version pinning: publish v2, old executions stay on v1.
  // After a publish there is no draft: the next save creates one at revision 1.
  const d2 = await owner.req('PUT', `/workflows/${wf.body.id}/draft`, { definition: { steps: definition.steps.slice(0, 2) }, draftId: null, expectedRevision: null });
  check(d2.status === 200 && d2.body.revision === 1, 'new draft after publish starts at revision 1');
  const v2 = await owner.req('POST', `/workflows/${wf.body.id}/versions`, { draftId: d2.body.id, expectedRevision: d2.body.revision });
  check(v2.status === 201 && v2.body.versionNumber === 2, 'publish version 2');
  const old = (await owner.req('GET', `/executions/${execId}`)).body;
  check(old.versionNumber === 1 && old.steps.length === 3, 'earlier execution stays pinned to version 1');

  // Audit, notifications, dashboard.
  const audit = (await owner.req('GET', `/audit-events?targetId=${approvalId}&pageSize=50`)).body;
  check(audit.items.some((a) => a.action === 'approval.approved'), 'approval decision audited');
  check((await operator.req('GET', '/audit-events')).status === 403, 'operator cannot read audit (403)');
  const notes = (await operator.req('GET', '/notifications?pageSize=50')).body;
  check(notes.items.some((n) => n.kind === 'execution.completed'), 'initiator notified of completion');
  const dash = (await owner.req('GET', '/dashboard/summary')).body;
  check(dash.executions.total >= 3 && dash.executions.succeeded >= 1, 'dashboard reflects real executions');

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('E2E aborted:', err.message);
  process.exit(1);
});
