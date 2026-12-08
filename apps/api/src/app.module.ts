import { DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import type { AppConfig } from './common/config/config';
import { ConfigModule } from './common/config/config.module';
import { DatabaseModule } from './common/database/database.module';
import { HttpExceptionFilter } from './common/errors/http-exception.filter';
import { loggerParams } from './common/logging/logger';
import { AuditModule } from './modules/audit/audit.module';
import { IdentityModule } from './modules/identity/identity.module';
import { invitationThrottlers } from './modules/identity/invitation-throttler.guard';
import { clientIp, loginEmail } from './modules/identity/login-throttler.guard';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { SystemModule } from './system/system.module';
import { ProjectsModule } from './modules/projects/projects.module';
import { WorkflowModule } from './modules/workflow/workflow.module';
import { ActivityRegistryModule } from './modules/activity-registry/activity-registry.module';
import { ExecutionModule } from './modules/execution/execution.module';
import { ApprovalsModule } from './modules/approvals/approvals.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { OrchestrationModule } from './orchestration/orchestration.module';

/** Root of the modular monolith. Business modules are listed explicitly (ADR-002, ADR-022). */
@Module({})
export class AppModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(config),
        LoggerModule.forRoot(loggerParams(config)),
        ThrottlerModule.forRoot([
          { name: 'login', ttl: 60_000, limit: config.LOGIN_RATE_LIMIT_PER_MINUTE },
          { name: 'login-ip', ttl: 60_000, limit: config.LOGIN_RATE_LIMIT_PER_MINUTE * 4, getTracker: (req) => clientIp(req) },
          { name: 'login-account', ttl: 15 * 60_000, limit: config.LOGIN_RATE_LIMIT_PER_MINUTE * 2, getTracker: (req) => loginEmail(req) },
          // ADR-026 §8: public invitation preview/accept; applied only by InvitationThrottlerGuard.
          ...invitationThrottlers(config),
        ]),
        DatabaseModule,
        AuditModule,
        NotificationsModule,
        IdentityModule,
        ProjectsModule,
        WorkflowModule,
        ActivityRegistryModule,
        ExecutionModule,
        ApprovalsModule,
        OrchestrationModule,
        DashboardModule,
        SystemModule,
      ],
      providers: [{ provide: APP_FILTER, useClass: HttpExceptionFilter }],
    };
  }
}
