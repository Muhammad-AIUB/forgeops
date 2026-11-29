import { Module } from '@nestjs/common';
import { WorkflowModule } from '../workflow/workflow.module';
import { ExecutionControlService } from './execution-control.service';
import { ExecutionStateStore } from './execution-state.store';
import { ExecutionController } from './execution.controller';
import { ExecutionService } from './execution.service';
import { TemporalClientGateway } from './temporal/temporal-client.gateway';
import { TemporalGateway } from './temporal/temporal-gateway';

/**
 * Execution module: authoritative writer of execution state; the only module that talks to Temporal.
 * Public interface: ExecutionService (API, Approvals, Dashboard), ExecutionControlService (Control Plane
 * Worker activities) and TemporalGateway. ExecutionStateStore is internal.
 */
@Module({
  imports: [WorkflowModule],
  controllers: [ExecutionController],
  providers: [
    ExecutionStateStore,
    ExecutionService,
    ExecutionControlService,
    { provide: TemporalGateway, useClass: TemporalClientGateway },
  ],
  exports: [ExecutionService, ExecutionControlService, TemporalGateway],
})
export class ExecutionModule {}
