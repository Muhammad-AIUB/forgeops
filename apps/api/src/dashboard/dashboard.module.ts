import { Module } from '@nestjs/common';
import { ApprovalsModule } from '../modules/approvals/approvals.module';
import { ExecutionModule } from '../modules/execution/execution.module';
import { WorkflowModule } from '../modules/workflow/workflow.module';
import { SystemModule } from '../system/system.module';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';

/** Dashboard read model composed from module public interfaces (no tables). */
@Module({
  imports: [WorkflowModule, ExecutionModule, ApprovalsModule, SystemModule],
  controllers: [DashboardController],
  providers: [DashboardService],
})
export class DashboardModule {}
