import { Module } from '@nestjs/common';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

/**
 * Projects module (ADR-022): project records with descriptive repository metadata.
 * No external integration exists; `integrationStatus` is always `not_configured`.
 * Public interface for other modules: ProjectsService (`getProjectRefs`, `assertAssignable`).
 */
@Module({
  controllers: [ProjectsController],
  providers: [ProjectsService],
  exports: [ProjectsService],
})
export class ProjectsModule {}
