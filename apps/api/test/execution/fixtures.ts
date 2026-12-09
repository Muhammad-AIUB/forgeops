import type { Pool } from 'pg';
import {
  CSRF_HEADER,
  REGISTRY_VERSION,
  temporalWorkflowIdFor,
  type ComponentHealthDto,
  type ExecutionSnapshot,
  type OrchestrationWorkflowState,
  type WorkflowStep,
} from '@forgeops/contracts';
import { TemporalGateway, type ApprovalDecisionSignal } from '../../src/modules/execution/temporal/temporal-gateway';
import { AppError } from '../../src/common/errors/app-error';
import { TEST_WORKSPACE_ID, type Session } from '../support/test-app';

/** Controllable fake for the Temporal adapter (API-only tests never start Temporal). */
export class FakeTemporalGateway extends TemporalGateway {
  enabled = true;
  failStart: Error | null = null;
  failSignal: Error | null = null;
  failCancel: Error | null = null;
  starts: ExecutionSnapshot[] = [];
  signals: Array<{ executionId: string; signal: ApprovalDecisionSignal }> = [];
  cancels: string[] = [];
  health: ComponentHealthDto[] | Error | null = null;
  /** Optional hook run inside startExecution (e.g. to simulate a cancel racing the start). */
  onStart: ((snapshot: ExecutionSnapshot) => Promise<void>) | null = null;
  /** When set, signalApprovalDecision waits for this promise first (a slow or hanging Temporal). */
  signalGate: Promise<void> | null = null;
  /** Workflow lifecycle per executionId reported by describeWorkflow (default: running). */
  workflowStates = new Map<string, OrchestrationWorkflowState>();
  failDescribe: Error | null = null;
  describes: string[] = [];

  reset(): void {
    this.enabled = true;
    this.failStart = this.failSignal = this.failCancel = null;
    this.starts = [];
    this.signals = [];
    this.cancels = [];
    this.health = null;
    this.onStart = null;
    this.signalGate = null;
    this.workflowStates = new Map();
    this.failDescribe = null;
    this.describes = [];
  }

  async startExecution(snapshot: ExecutionSnapshot): Promise<{ temporalWorkflowId: string }> {
    if (this.failStart) throw this.failStart;
    if (this.onStart) await this.onStart(snapshot);
    this.starts.push(snapshot);
    return { temporalWorkflowId: temporalWorkflowIdFor(snapshot.executionId) };
  }
  async signalApprovalDecision(executionId: string, signal: ApprovalDecisionSignal): Promise<void> {
    if (this.signalGate) await this.signalGate;
    if (this.failSignal) throw this.failSignal;
    this.signals.push({ executionId, signal });
  }
  async describeWorkflow(executionId: string): Promise<OrchestrationWorkflowState> {
    this.describes.push(executionId);
    if (this.failDescribe) throw this.failDescribe;
    return this.workflowStates.get(executionId) ?? 'running';
  }
  async cancelExecution(executionId: string): Promise<void> {
    if (this.failCancel) throw this.failCancel;
    this.cancels.push(executionId);
  }
  async checkHealth(): Promise<ComponentHealthDto[]> {
    if (this.health instanceof Error) throw this.health;
    const checkedAt = new Date().toISOString();
    return (
      this.health ?? [
        { name: 'temporal', status: 'up', detail: 'Connected', latencyMs: 3, checkedAt },
        { name: 'control-plane-worker', status: 'up', detail: '1 poller', latencyMs: 3, checkedAt },
      ]
    );
  }
}

export const temporalDown = (): AppError => AppError.unavailable('TEMPORAL_UNAVAILABLE', 'down');

export const LOG_STEP: WorkflowStep = {
  id: 'log',
  name: 'Log start',
  activityType: 'core.log-message',
  activityVersion: 1,
  inputs: { message: 'hello' },
};
export const DEPLOY_STEP: WorkflowStep = {
  id: 'deploy',
  name: 'Deploy to staging',
  activityType: 'release.simulated-deploy',
  activityVersion: 1,
  inputs: { environment: 'staging', version: 'v1.0.0' },
};
export const CHECKSUM_STEP: WorkflowStep = {
  id: 'checksum',
  name: 'Checksum',
  activityType: 'core.checksum',
  activityVersion: 1,
  inputs: { text: 'abc' },
  requiresApproval: true,
};

export interface WorkflowFixture {
  workflowId: string;
  versionId: string;
}

/** Inserts a workflow with one PUBLISHED version directly (test fixture; the Workflow module owns these tables). */
export async function createPublishedWorkflow(
  pool: Pool,
  createdBy: string,
  options: { steps?: WorkflowStep[]; archived?: boolean; projectId?: string | null; name?: string; workspaceId?: string } = {},
): Promise<WorkflowFixture> {
  // The workflow lives in its creator's workspace unless the test names one (TEST_WORKSPACE_ID for unknown creators).
  const { rows } = await pool.query<{ id: string }>(
    `insert into workflows (name, project_id, archived, created_by, workspace_id)
     values ($1, $2, $3, $4, coalesce($5::uuid, (select workspace_id from users where id = $4), $6::uuid)) returning id`,
    [options.name ?? 'Release pipeline', options.projectId ?? null, options.archived ?? false, createdBy, options.workspaceId ?? null, TEST_WORKSPACE_ID],
  );
  const workflowId = rows[0]!.id;
  const versionId = await addVersion(pool, workflowId, createdBy, 'PUBLISHED', options.steps ?? [LOG_STEP, DEPLOY_STEP], 1);
  return { workflowId, versionId };
}

export async function addVersion(
  pool: Pool,
  workflowId: string,
  createdBy: string,
  status: 'DRAFT' | 'PUBLISHED',
  steps: WorkflowStep[],
  versionNumber: number | null,
): Promise<string> {
  const published = status === 'PUBLISHED';
  const { rows } = await pool.query<{ id: string }>(
    `insert into workflow_versions (workflow_id, status, version_number, definition, registry_version, created_by, published_at, published_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [
      workflowId,
      status,
      published ? versionNumber : null,
      JSON.stringify({ steps }),
      published ? REGISTRY_VERSION : null,
      createdBy,
      published ? new Date() : null,
      published ? createdBy : null,
    ],
  );
  return rows[0]!.id;
}

/** Starts an execution through the API and returns its id (expects 202). */
export async function startExecution(session: Session, wf: WorkflowFixture, idempotencyKey?: string): Promise<string> {
  let req = session.agent.post(`/api/v1/workflows/${wf.workflowId}/executions`).set(CSRF_HEADER, session.csrf);
  if (idempotencyKey) req = req.set('Idempotency-Key', idempotencyKey);
  const res = await req.send({ workflowVersionId: wf.versionId });
  if (res.status !== 202) throw new Error(`start failed: ${res.status} ${JSON.stringify(res.body)}`);
  return (res.body as { executionId: string }).executionId;
}

export async function executionRow(pool: Pool, id: string): Promise<Record<string, unknown>> {
  const { rows } = await pool.query(`select * from executions where id = $1`, [id]);
  return rows[0] as Record<string, unknown>;
}

export async function stepStatuses(pool: Pool, id: string): Promise<Record<string, string>> {
  const { rows } = await pool.query<{ step_id: string; status: string }>(
    `select step_id, status from execution_steps where execution_id = $1 order by index`,
    [id],
  );
  return Object.fromEntries(rows.map((r) => [r.step_id, r.status]));
}

export async function auditActions(pool: Pool, targetId?: string): Promise<Array<{ action: string; outcome: string; severity: string; metadata: Record<string, unknown> }>> {
  const { rows } = await pool.query(
    `select action, outcome, severity, metadata from audit_events ${targetId ? 'where target_id = $1' : ''} order by occurred_at, id`,
    targetId ? [targetId] : [],
  );
  return rows;
}
