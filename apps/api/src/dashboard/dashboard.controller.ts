import { Controller, Get } from '@nestjs/common';
import type { DashboardSummaryDto } from '@forgeops/contracts';
import { RequirePermissions, WorkspaceId } from '../common/auth/decorators';
import { DashboardService } from './dashboard.service';

@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  /** Needs the read permissions shared by both roles; no Owner-only data is included. */
  @Get('summary')
  @RequirePermissions('workflow:read', 'execution:read')
  summary(@WorkspaceId() workspaceId: string): Promise<DashboardSummaryDto> {
    return this.dashboard.summary(workspaceId);
  }
}
