import { Controller, Get, Param } from '@nestjs/common';
import type { ActivityCatalogDto, ActivityDto } from '@forgeops/contracts';
import { RequirePermissions } from '../../common/auth/decorators';
import { AppError } from '../../common/errors/app-error';
import { ActivityRegistryService } from './activity-registry.service';

const ACTIVITY_TYPE_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/** Activity Registry API (IMPLEMENTATION_PLAN.md §4, §8). Requires `activity:read`. */
@Controller('activities')
@RequirePermissions('activity:read')
export class ActivityRegistryController {
  constructor(private readonly registry: ActivityRegistryService) {}

  @Get()
  list(): ActivityCatalogDto {
    return this.registry.list();
  }

  @Get(':type')
  get(@Param('type') type: string): ActivityDto {
    if (type.length > 100 || !ACTIVITY_TYPE_PATTERN.test(type)) throw AppError.notFound('Activity', 'ACTIVITY_NOT_FOUND');
    return this.registry.get(type);
  }
}
