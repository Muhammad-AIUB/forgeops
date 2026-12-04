import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import { tsToMs } from '@temporalio/common/lib/time';
import {
  APPROVAL_DECISION_SIGNAL,
  CONTROL_PLANE_TASK_QUEUE,
  INTERPRETER_WORKFLOW_TYPE,
  temporalWorkflowIdFor,
  type ComponentHealthDto,
  type ExecutionSnapshot,
  type OrchestrationWorkflowState,
} from '@forgeops/contracts';
import { APP_CONFIG, temporalConnectionOptions, type AppConfig } from '../../../common/config/config';
import { AppError } from '../../../common/errors/app-error';
import { TemporalGateway, type ApprovalDecisionSignal } from './temporal-gateway';

const unavailable = (): AppError => AppError.unavailable('TEMPORAL_UNAVAILABLE', 'The orchestration engine is not available.');

/** Connection attempt budget; a slow or absent server must not hang API requests. */
const CONNECT_TIMEOUT_MS = 5_000;
/** Deadline for health RPCs. */
const HEALTH_DEADLINE_MS = 3_000;
/**
 * Deadline for an approval signal RPC once connected (L4.1). Keeps one delivery attempt (connect + signal)
 * well inside the approval redelivery backoff, so attempts on the same decision do not overlap.
 */
const SIGNAL_DEADLINE_MS = 5_000;
/** Temporal workflow execution status → ForgeOps lifecycle name (ADR-023). PAUSED is still open. */
const WORKFLOW_STATE_BY_STATUS: Partial<Record<string, OrchestrationWorkflowState>> = {
  RUNNING: 'running',
  PAUSED: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  TERMINATED: 'terminated',
  TIMED_OUT: 'timed_out',
  CONTINUED_AS_NEW: 'continued_as_new',
};
/** temporal.api.enums.v1 values (numeric, to avoid a direct dependency on @temporalio/proto). */
const TASK_QUEUE_KIND_NORMAL = 1;
const TASK_QUEUE_TYPE_WORKFLOW = 1;
/** A Control Plane Worker counts as up if it polled the task queue this recently. */
export const WORKER_POLL_FRESHNESS_MS = 2 * 60_000;

/**
 * Temporal client adapter of the Execution module (ADR-007 F1: only Execution talks to Temporal).
 * Client only: it starts, signals and cancels interpreter workflows; it never runs workflow code.
 * Connects lazily to TEMPORAL_ADDRESS / TEMPORAL_NAMESPACE and closes on shutdown. Temporal identifiers
 * and error details never leave the API (API_DESIGN.md §7): failures become 503 TEMPORAL_UNAVAILABLE.
 */
@Injectable()
export class TemporalClientGateway extends TemporalGateway implements OnApplicationShutdown {
  readonly enabled: boolean;
  private readonly logger = new Logger('TemporalClientGateway');
  private clientPromise: Promise<{ client: Client; connection: Connection }> | undefined;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    super();
    this.enabled = config.TEMPORAL_ENABLED;
  }

  /**
   * Idempotent per executionId: the workflow id is derived from it, a running workflow with that id is
   * reused (conflict policy USE_EXISTING), and a closed one is never started again (REJECT_DUPLICATE;
   * terminal executions cannot restart, EXECUTION_STATE_MACHINE.md §4) — both count as "already started".
   */
  async startExecution(snapshot: ExecutionSnapshot): Promise<{ temporalWorkflowId: string }> {
    const workflowId = temporalWorkflowIdFor(snapshot.executionId);
    const { client } = await this.connect();
    try {
      await client.workflow.start(INTERPRETER_WORKFLOW_TYPE, {
        taskQueue: CONTROL_PLANE_TASK_QUEUE,
        workflowId,
        args: [snapshot],
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
        workflowIdConflictPolicy: 'USE_EXISTING',
      });
    } catch (err) {
      if (err instanceof WorkflowExecutionAlreadyStartedError) return { temporalWorkflowId: workflowId };
      throw this.toAppError(err, 'startExecution');
    }
    return { temporalWorkflowId: workflowId };
  }

  async signalApprovalDecision(executionId: string, signal: ApprovalDecisionSignal): Promise<void> {
    const { client, connection } = await this.connect();
    try {
      await connection.withDeadline(Date.now() + SIGNAL_DEADLINE_MS, () =>
        client.workflow.getHandle(temporalWorkflowIdFor(executionId)).signal(APPROVAL_DECISION_SIGNAL, signal),
      );
    } catch (err) {
      throw this.toAppError(err, 'signalApprovalDecision');
    }
  }

  async describeWorkflow(executionId: string): Promise<OrchestrationWorkflowState> {
    const { client, connection } = await this.connect();
    try {
      const description = await connection.withDeadline(Date.now() + HEALTH_DEADLINE_MS, () =>
        client.workflow.getHandle(temporalWorkflowIdFor(executionId)).describe(),
      );
      return WORKFLOW_STATE_BY_STATUS[description.status.name] ?? 'unknown';
    } catch (err) {
      // Definite answer from Temporal; NamespaceNotFound, deadlines and connection errors stay uncertain.
      if (err instanceof WorkflowNotFoundError) return 'not_found';
      throw this.toAppError(err, 'describeWorkflow');
    }
  }

  async cancelExecution(executionId: string): Promise<void> {
    const { client } = await this.connect();
    try {
      await client.workflow.getHandle(temporalWorkflowIdFor(executionId)).cancel();
    } catch (err) {
      throw this.toAppError(err, 'cancelExecution');
    }
  }

  async checkHealth(): Promise<ComponentHealthDto[]> {
    const checkedAt = (): string => new Date().toISOString();
    if (!this.enabled) {
      const detail = 'Temporal is disabled by configuration (TEMPORAL_ENABLED=false)';
      return [
        { name: 'temporal', status: 'unknown', detail, latencyMs: null, checkedAt: checkedAt() },
        { name: 'control-plane-worker', status: 'unknown', detail, latencyMs: null, checkedAt: checkedAt() },
      ];
    }

    let client: Client;
    let connection: Connection;
    const started = Date.now();
    try {
      ({ client, connection } = await this.connect());
      await connection.withDeadline(Date.now() + HEALTH_DEADLINE_MS, () => client.workflowService.getSystemInfo({}));
    } catch {
      const detail = 'Temporal server is not reachable';
      return [
        { name: 'temporal', status: 'down', detail, latencyMs: null, checkedAt: checkedAt() },
        { name: 'control-plane-worker', status: 'unknown', detail: 'Cannot check pollers while Temporal is down', latencyMs: null, checkedAt: checkedAt() },
      ];
    }
    const temporalCheck: ComponentHealthDto = {
      name: 'temporal',
      status: 'up',
      detail: 'Temporal server reachable',
      latencyMs: Date.now() - started,
      checkedAt: checkedAt(),
    };

    const pollStarted = Date.now();
    try {
      const res = await connection.withDeadline(Date.now() + HEALTH_DEADLINE_MS, () =>
        client.workflowService.describeTaskQueue({
          namespace: this.config.TEMPORAL_NAMESPACE,
          taskQueue: { name: CONTROL_PLANE_TASK_QUEUE, kind: TASK_QUEUE_KIND_NORMAL },
          taskQueueType: TASK_QUEUE_TYPE_WORKFLOW,
        }),
      );
      const now = Date.now();
      const fresh = (res.pollers ?? []).filter((p) => p.lastAccessTime && now - tsToMs(p.lastAccessTime) <= WORKER_POLL_FRESHNESS_MS);
      return [
        temporalCheck,
        {
          name: 'control-plane-worker',
          status: fresh.length > 0 ? 'up' : 'down',
          detail: fresh.length > 0 ? `${fresh.length} poller(s) active on the control-plane task queue` : 'No Control Plane Worker is polling the task queue',
          latencyMs: now - pollStarted,
          checkedAt: checkedAt(),
        },
      ];
    } catch {
      return [
        temporalCheck,
        { name: 'control-plane-worker', status: 'unknown', detail: 'Task queue pollers could not be checked', latencyMs: null, checkedAt: checkedAt() },
      ];
    }
  }

  async onApplicationShutdown(): Promise<void> {
    const pending = this.clientPromise;
    this.clientPromise = undefined;
    if (!pending) return;
    try {
      const { connection } = await pending;
      await connection.close();
    } catch {
      // Connection never opened; nothing to close.
    }
  }

  private connect(): Promise<{ client: Client; connection: Connection }> {
    if (!this.enabled) return Promise.reject(unavailable());
    this.clientPromise ??= (async () => {
      const connection = await Connection.connect({ ...temporalConnectionOptions(this.config), connectTimeout: CONNECT_TIMEOUT_MS });
      return { connection, client: new Client({ connection, namespace: this.config.TEMPORAL_NAMESPACE }) };
    })();
    return this.clientPromise.catch((err: unknown) => {
      // Forget the failed attempt so the next call reconnects.
      this.clientPromise = undefined;
      this.logger.warn(`Temporal connection failed: ${err instanceof Error ? err.name : 'unknown error'}`);
      throw unavailable();
    });
  }

  private toAppError(err: unknown, operation: string): AppError {
    if (err instanceof AppError) return err;
    if (err instanceof WorkflowNotFoundError) {
      return AppError.conflict('EXECUTION_NOT_ACTIVE', 'The execution is not running in the orchestration engine.');
    }
    this.logger.warn(`Temporal ${operation} failed: ${err instanceof Error ? err.name : 'unknown error'}`);
    return unavailable();
  }
}
