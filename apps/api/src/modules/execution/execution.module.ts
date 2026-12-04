import { Module } from '@nestjs/common';
import { WorkflowModule } from '../workflow/workflow.module';
import { ExecutionControlService } from './execution-control.service';
import { ExecutionReconciliationService } from './execution-reconciliation.service';
import { ExecutionStateStore } from './execution-state.store';
import { ExecutionController } from './execution.controller';
import { ExecutionService } from './execution.service';
import { TemporalClientGateway } from './temporal/temporal-client.gateway';
import { TemporalGateway } from './temporal/temporal-gateway';

/**
 * Execution module: authoritative writer of execution state; the only module that talks to Temporal.
 * Public interface: ExecutionService (API, Approvals, Dashboard), ExecutionControlService (Control Plane
 * Worker activities), ExecutionReconciliationService (Control Plane Worker scan, ADR-023) and TemporalGateway.
 * ExecutionStateStore is internal.
 */
@Module({
  imports: [WorkflowModule],
  controllers: [ExecutionController],
  providers: [
    ExecutionStateStore,
    ExecutionService,
    ExecutionControlService,
    ExecutionReconciliationService,
    { provide: TemporalGateway, useClass: TemporalClientGateway },
  ],
  exports: [ExecutionService, ExecutionControlService, ExecutionReconciliationService, TemporalGateway],
})
export class ExecutionModule {}
