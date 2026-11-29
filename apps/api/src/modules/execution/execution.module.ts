import { Module } from '@nestjs/common';
import { WorkflowModule } from '../workflow/workflow.module';
import { ExecutionControlService } from './execution-control.service';
import { TemporalClientGateway } from './temporal/temporal-client.gateway';
import { TemporalGateway } from './temporal/temporal-gateway';

/** Execution module: authoritative writer of execution state; the only module that talks to Temporal. */
@Module({
  imports: [WorkflowModule],
  providers: [ExecutionControlService, { provide: TemporalGateway, useClass: TemporalClientGateway }],
  exports: [ExecutionControlService, TemporalGateway],
})
export class ExecutionModule {}
