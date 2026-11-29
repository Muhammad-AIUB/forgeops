import { Module } from '@nestjs/common';
import { WorkflowPublicService } from './workflow-public.service';

/** Workflow module: definitions, drafts, immutable published versions (ADR-005, ADR-006, ADR-008). */
@Module({
  providers: [WorkflowPublicService],
  exports: [WorkflowPublicService],
})
export class WorkflowModule {}
