import { Controller, Get } from '@nestjs/common';
import { Public } from '../common/auth/decorators';

/** Public liveness probe. Reports nothing about dependencies (see /system/health for that). */
@Controller()
export class HealthController {
  @Public()
  @Get('health')
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }
}
