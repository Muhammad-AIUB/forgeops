import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../common/auth/decorators';
import { SystemService } from './system.service';

/**
 * Public probes for hosting platforms and uptime monitors. Neither reports details about dependencies
 * (authenticated `/system/health` does that).
 */
@Controller()
export class HealthController {
  constructor(private readonly system: SystemService) {}

  /** Liveness: the process answers HTTP. Says nothing about dependencies. */
  @Public()
  @Get('health')
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /** Readiness: 200 only when PostgreSQL and Temporal are both reachable, otherwise 503. */
  @Public()
  @Get('ready')
  async ready(@Res({ passthrough: true }) res: Response): Promise<{ status: 'ready' | 'not_ready' }> {
    if (await this.system.ready()) return { status: 'ready' };
    res.status(503);
    return { status: 'not_ready' };
  }
}
