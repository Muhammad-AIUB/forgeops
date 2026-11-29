import { Module } from '@nestjs/common';
import { ExecutionModule } from '../execution/execution.module';
import { ApprovalsController } from './approvals.controller';
import { ApprovalsService } from './approvals.service';

/** Approvals module (ADR-007): depends on Execution, never the other way round. */
@Module({
  imports: [ExecutionModule],
  controllers: [ApprovalsController],
  providers: [ApprovalsService],
  exports: [ApprovalsService],
})
export class ApprovalsModule {}
