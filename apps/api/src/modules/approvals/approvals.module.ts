import { Module } from '@nestjs/common';
import { ExecutionModule } from '../execution/execution.module';
import { ApprovalsService } from './approvals.service';

/** Approvals module (ADR-007): depends on Execution, never the other way round. */
@Module({
  imports: [ExecutionModule],
  providers: [ApprovalsService],
  exports: [ApprovalsService],
})
export class ApprovalsModule {}
