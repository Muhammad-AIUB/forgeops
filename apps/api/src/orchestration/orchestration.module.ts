import { Module } from '@nestjs/common';
import { ApprovalsModule } from '../modules/approvals/approvals.module';
import { ExecutionModule } from '../modules/execution/execution.module';
import { ControlPlaneActivities } from './activities/control-plane.activities';
import { DispatchKeyStore } from './dispatch/dispatch-keys';
import { WorkerRuntimeClient } from './dispatch/worker-runtime.client';

/**
 * Control Plane Worker wiring (ADR-021): control-plane activities, job signing and the Worker Runtime
 * client. Not a business module and owns no tables. Importing it starts nothing: the Temporal Worker is
 * created only by `control-plane-worker.ts`, and the dispatch keys load lazily on the first dispatch, so
 * the API process (AppModule) can import it safely without keys or a Temporal worker.
 * The Temporal *client* adapter lives in the Execution module (ADR-007 F1).
 */
@Module({
  imports: [ExecutionModule, ApprovalsModule],
  providers: [DispatchKeyStore, WorkerRuntimeClient, ControlPlaneActivities],
  exports: [ControlPlaneActivities],
})
export class OrchestrationModule {}
