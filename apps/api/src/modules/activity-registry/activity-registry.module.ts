import { Module } from '@nestjs/common';
import { ActivityRegistryController } from './activity-registry.controller';
import { ActivityRegistryService } from './activity-registry.service';

/**
 * Activity Registry API: read-only HTTP view of the `@forgeops/contracts` catalog.
 * Not a business module and owns no tables (IMPLEMENTATION_PLAN.md §1).
 */
@Module({
  controllers: [ActivityRegistryController],
  providers: [ActivityRegistryService],
  exports: [ActivityRegistryService],
})
export class ActivityRegistryModule {}
