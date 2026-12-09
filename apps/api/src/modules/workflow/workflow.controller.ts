import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  createWorkflowRequestSchema,
  discardDraftQuerySchema,
  duplicateWorkflowRequestSchema,
  listWorkflowsQuerySchema,
  paginationQuerySchema,
  publishVersionRequestSchema,
  saveDraftRequestSchema,
  updateWorkflowRequestSchema,
  type DefinitionValidationDto,
  type DiscardDraftQuery,
  type Page,
  type PaginationQuery,
  type PublishVersionRequest,
  type SaveDraftRequest,
  type UpdateWorkflowRequest,
  type WorkflowDetailDto,
  type WorkflowSummaryDto,
  type WorkflowVersionDto,
} from '@forgeops/contracts';
import type { RequestContext } from '../../common/auth/auth-user';
import { ReqContext, RequirePermissions, WorkspaceId } from '../../common/auth/decorators';
import { UuidParamPipe, ZodPipe } from '../../common/validation/zod.pipe';
import { WorkflowService, type CreateWorkflowInput, type ListWorkflowsQuery } from './workflow.service';

const workflowIdPipe = new UuidParamPipe('Workflow');
const versionIdPipe = new UuidParamPipe('Workflow version');

/**
 * Optional body for `POST /workflows/:id/draft/validate`: validates unsaved builder content when given,
 * otherwise the stored draft. Server-local (no contract change).
 */
export const validateDraftRequestSchema = z.object({ definition: z.unknown().optional() }).strict();

/**
 * Workflow management HTTP API (IMPLEMENTATION_PLAN.md §4). Read: `workflow:read`; create: `workflow:create`;
 * every change (drafts, validate, publish, archive, duplicate, metadata): `workflow:edit`.
 */
@Controller('workflows')
@RequirePermissions('workflow:read')
export class WorkflowController {
  constructor(private readonly workflows: WorkflowService) {}

  @Get()
  list(@WorkspaceId() workspaceId: string, @Query(new ZodPipe(listWorkflowsQuerySchema)) query: ListWorkflowsQuery): Promise<Page<WorkflowSummaryDto>> {
    return this.workflows.list(workspaceId, query);
  }

  @Post()
  @RequirePermissions('workflow:create')
  create(@Body(new ZodPipe(createWorkflowRequestSchema)) body: CreateWorkflowInput, @ReqContext() ctx: RequestContext): Promise<WorkflowDetailDto> {
    return this.workflows.create(body, ctx);
  }

  @Get(':id')
  get(@WorkspaceId() workspaceId: string, @Param('id', workflowIdPipe) id: string): Promise<WorkflowDetailDto> {
    return this.workflows.get(workspaceId, id);
  }

  @Patch(':id')
  @RequirePermissions('workflow:edit')
  update(
    @Param('id', workflowIdPipe) id: string,
    @Body(new ZodPipe(updateWorkflowRequestSchema)) body: UpdateWorkflowRequest,
    @ReqContext() ctx: RequestContext,
  ): Promise<WorkflowDetailDto> {
    return this.workflows.update(id, body, ctx);
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermissions('workflow:edit')
  archive(@Param('id', workflowIdPipe) id: string, @ReqContext() ctx: RequestContext): Promise<WorkflowDetailDto> {
    return this.workflows.archive(id, ctx);
  }

  @Post(':id/duplicate')
  @RequirePermissions('workflow:edit')
  duplicate(
    @Param('id', workflowIdPipe) id: string,
    @Body(new ZodPipe(duplicateWorkflowRequestSchema)) body: { name: string },
    @ReqContext() ctx: RequestContext,
  ): Promise<WorkflowDetailDto> {
    return this.workflows.duplicate(id, body.name, ctx);
  }

  @Get(':id/versions')
  listVersions(
    @WorkspaceId() workspaceId: string,
    @Param('id', workflowIdPipe) id: string,
    @Query(new ZodPipe(paginationQuerySchema)) query: PaginationQuery,
  ): Promise<Page<WorkflowVersionDto>> {
    return this.workflows.listVersions(workspaceId, id, query);
  }

  @Get(':id/versions/:versionId')
  getVersion(
    @WorkspaceId() workspaceId: string,
    @Param('id', workflowIdPipe) id: string, @Param('versionId', versionIdPipe) versionId: string): Promise<WorkflowVersionDto> {
    return this.workflows.getVersion(workspaceId, id, versionId);
  }

  /** Publishes the current draft as the next immutable version (201). */
  @Post(':id/versions')
  @RequirePermissions('workflow:edit')
  publish(
    @Param('id', workflowIdPipe) id: string,
    @Body(new ZodPipe(publishVersionRequestSchema)) body: PublishVersionRequest,
    @ReqContext() ctx: RequestContext,
  ): Promise<WorkflowVersionDto> {
    return this.workflows.publish(id, body, ctx);
  }

  @Put(':id/draft')
  @RequirePermissions('workflow:edit')
  saveDraft(
    @Param('id', workflowIdPipe) id: string,
    @Body(new ZodPipe(saveDraftRequestSchema)) body: SaveDraftRequest,
    @ReqContext() ctx: RequestContext,
  ): Promise<WorkflowVersionDto> {
    return this.workflows.saveDraft(id, body, ctx);
  }

  @Delete(':id/draft')
  @HttpCode(204)
  @RequirePermissions('workflow:edit')
  async discardDraft(
    @Param('id', workflowIdPipe) id: string,
    @Query(new ZodPipe(discardDraftQuerySchema)) query: DiscardDraftQuery,
    @ReqContext() ctx: RequestContext,
  ): Promise<void> {
    await this.workflows.discardDraft(id, query, ctx);
  }

  @Post(':id/draft/validate')
  @HttpCode(200)
  @RequirePermissions('workflow:edit')
  validateDraft(
    @WorkspaceId() workspaceId: string,
    @Param('id', workflowIdPipe) id: string,
    @Body(new ZodPipe(validateDraftRequestSchema)) body: z.output<typeof validateDraftRequestSchema>,
  ): Promise<DefinitionValidationDto> {
    return this.workflows.validateDraft(workspaceId, id, body.definition);
  }
}
