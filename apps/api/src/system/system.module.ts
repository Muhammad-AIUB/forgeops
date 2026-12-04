import { Module } from '@nestjs/common';
import { ApprovalsModule } from '../modules/approvals/approvals.module';
import { ExecutionModule } from '../modules/execution/execution.module';
import { HealthController } from './health.controller';
import { SystemController } from './system.controller';
import { SystemService } from './system.service';

/**
 * Health and safe environment info (no tables). Uses Execution's TemporalGateway for orchestration checks and
 * the Approvals public interface for approval signal delivery health (L4.3).
 */
@Module({
  imports: [ExecutionModule, ApprovalsModule],
  controllers: [HealthController, SystemController],
  providers: [SystemService],
  exports: [SystemService],
})
export class SystemModule {}
