import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { WorkflowController } from './workflow.controller';
import { WorkflowPublicService } from './workflow-public.service';
import { WorkflowService } from './workflow.service';

/**
 * Workflow module: definitions, drafts, immutable published versions (ADR-005, ADR-006, ADR-008).
 * Project ids are validated through the Projects public interface; no cross-module FK (ADR-003).
 * Public interface for other modules: WorkflowPublicService.
 */
@Module({
  imports: [ProjectsModule],
  controllers: [WorkflowController],
  providers: [WorkflowService, WorkflowPublicService],
  exports: [WorkflowPublicService],
})
export class WorkflowModule {}
