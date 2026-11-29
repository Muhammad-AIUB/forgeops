import { DynamicModule, Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import type { AppConfig } from '../../common/config/config';
import { ConfigModule } from '../../common/config/config.module';
import { DatabaseModule } from '../../common/database/database.module';
import { loggerParams } from '../../common/logging/logger';
import { ApprovalsModule } from '../../modules/approvals/approvals.module';
import { AuditModule } from '../../modules/audit/audit.module';
import { ExecutionModule } from '../../modules/execution/execution.module';
import { IdentityModule } from '../../modules/identity/identity.module';
import { NotificationsModule } from '../../modules/notifications/notifications.module';
import { ProjectsModule } from '../../modules/projects/projects.module';
import { WorkflowModule } from '../../modules/workflow/workflow.module';
import { OrchestrationModule } from '../orchestration.module';

/**
 * Root module of the Control Plane Worker's Nest application context (no HTTP server).
 * It holds the modules whose public interfaces the control-plane activities call. Identity is included
 * for its directory service (used by Approvals/Notifications); its HTTP guards are inert without a
 * server, and ThrottlerModule only satisfies the login guard's dependency.
 */
@Module({})
export class ControlPlaneWorkerModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: ControlPlaneWorkerModule,
      imports: [
        ConfigModule.forRoot(config),
        LoggerModule.forRoot(loggerParams(config)),
        ThrottlerModule.forRoot([{ name: 'login', ttl: 60_000, limit: config.LOGIN_RATE_LIMIT_PER_MINUTE }]),
        DatabaseModule,
        AuditModule,
        NotificationsModule,
        IdentityModule,
        ProjectsModule,
        WorkflowModule,
        ExecutionModule,
        ApprovalsModule,
        OrchestrationModule,
      ],
    };
  }
}
