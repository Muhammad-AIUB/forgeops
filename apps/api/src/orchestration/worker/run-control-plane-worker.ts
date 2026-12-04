import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NativeConnection, Worker } from '@temporalio/worker';
import { Logger as PinoLogger } from 'nestjs-pino';
import { CONTROL_PLANE_TASK_QUEUE } from '@forgeops/contracts';
import { temporalConnectionOptions, type AppConfig } from '../../common/config/config';
import { ApprovalsService } from '../../modules/approvals/approvals.service';
import { ExecutionReconciliationService } from '../../modules/execution/execution-reconciliation.service';
import { ControlPlaneActivities, createActivityHandlers } from '../activities/control-plane.activities';
import { DispatchKeyStore } from '../dispatch/dispatch-keys';
import { startApprovalSignalRedelivery } from './approval-signal-redelivery';
import { ControlPlaneWorkerModule } from './control-plane-worker.module';

/** Compiled interpreter workflow (dist/orchestration/workflows/interpreter.workflow.js at runtime). */
export function interpreterWorkflowPath(): string {
  return require.resolve('../workflows/interpreter.workflow');
}

/**
 * Bundler modules the interpreter must never load. The workflow imports none of them at runtime; listing
 * them keeps an accidental transitive import from pulling Node-only code into the sandbox bundle
 * (the build then fails loudly instead).
 */
export const WORKFLOW_BUNDLE_IGNORED_MODULES = ['@nestjs/common', '@nestjs/core', 'nestjs-pino', 'pg', 'drizzle-orm', 'zod'];

/**
 * Starts the trusted Control Plane Worker (ADR-021): a Nest application context (no HTTP) for the module
 * interfaces, plus a Temporal Worker on CONTROL_PLANE_TASK_QUEUE running the interpreter and the
 * control-plane activities. Holds DB + Temporal credentials and the job-signing key; it never runs step
 * logic itself. Returns when the worker has shut down (SIGINT/SIGTERM are handled by the Temporal runtime).
 */
export async function runControlPlaneWorker(config: AppConfig): Promise<void> {
  const app = await NestFactory.createApplicationContext(ControlPlaneWorkerModule.forRoot(config), { bufferLogs: true });
  app.useLogger(app.get(PinoLogger));
  app.enableShutdownHooks();
  const logger = new Logger('ControlPlaneWorker');

  // Fail closed before polling Temporal: a worker without valid dispatch keys would accept workflow tasks
  // and then fail every step (ADR-021 security assessment F-03). Errors name settings, never key material.
  try {
    const { keyIds } = app.get(DispatchKeyStore).get();
    logger.log(`Dispatch keys loaded (control plane ${keyIds.controlPlane}, worker runtime ${keyIds.workerRuntime.join(',')})`);
  } catch (err) {
    await app.close();
    throw err;
  }

  let connection: NativeConnection | undefined;
  try {
    connection = await NativeConnection.connect(temporalConnectionOptions(config));
    const worker = await Worker.create({
      connection,
      namespace: config.TEMPORAL_NAMESPACE,
      taskQueue: CONTROL_PLANE_TASK_QUEUE,
      workflowsPath: interpreterWorkflowPath(),
      activities: createActivityHandlers(app.get(ControlPlaneActivities)),
      bundlerOptions: { ignoreModules: WORKFLOW_BUNDLE_IGNORED_MODULES },
      // Graceful shutdown: in-flight activities get time to finish recording before the process exits.
      shutdownGraceTime: '30 seconds',
    });
    logger.log(`Control Plane Worker polling task queue "${CONTROL_PLANE_TASK_QUEUE}" in namespace "${config.TEMPORAL_NAMESPACE}"`);
    const approvals = app.get(ApprovalsService);
    const reconciliation = app.get(ExecutionReconciliationService);
    const stopRedelivery = startApprovalSignalRedelivery(() => approvals.redeliverPendingDecisions(), logger, {
      summarize: () => approvals.getSignalDeliverySummary(),
      reconcile: () => reconciliation.reconcileOrphanedExecutions(),
      cleanupApprovals: () => approvals.cancelPendingForTerminalExecutions(),
    });
    try {
      await worker.run();
    } finally {
      stopRedelivery();
    }
    logger.log('Control Plane Worker stopped');
  } finally {
    await connection?.close();
    await app.close();
  }
}
