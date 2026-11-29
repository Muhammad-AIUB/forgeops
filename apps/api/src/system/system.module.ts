import { Module } from '@nestjs/common';
import { ExecutionModule } from '../modules/execution/execution.module';
import { HealthController } from './health.controller';
import { SystemController } from './system.controller';
import { SystemService } from './system.service';

/** Health and safe environment info (no tables). Uses Execution's TemporalGateway for orchestration checks. */
@Module({
  imports: [ExecutionModule],
  controllers: [HealthController, SystemController],
  providers: [SystemService],
  exports: [SystemService],
})
export class SystemModule {}
