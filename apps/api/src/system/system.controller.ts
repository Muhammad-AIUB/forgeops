import { Controller, Get } from '@nestjs/common';
import type { SystemHealthDto, SystemInfoDto } from '@forgeops/contracts';
import { RequirePermissions, WorkspaceId } from '../common/auth/decorators';
import { SystemService } from './system.service';

/** Authenticated system health and safe environment info (Feature 13). The public liveness probe is /health. */
@Controller('system')
@RequirePermissions('system:read')
export class SystemController {
  constructor(private readonly system: SystemService) {}

  @Get('health')
  health(@WorkspaceId() workspaceId: string): Promise<SystemHealthDto> {
    return this.system.health(workspaceId);
  }

  @Get('info')
  info(): SystemInfoDto {
    return this.system.info();
  }
}
