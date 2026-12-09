import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  createProjectRequestSchema,
  listProjectsQuerySchema,
  updateProjectRequestSchema,
  type Page,
  type ProjectDto,
  type UpdateProjectRequest,
} from '@forgeops/contracts';
import type { RequestContext } from '../../common/auth/auth-user';
import { ReqContext, RequirePermissions, WorkspaceId } from '../../common/auth/decorators';
import { UuidParamPipe, ZodPipe } from '../../common/validation/zod.pipe';
import { ProjectsService, type CreateProjectInput, type ListProjectsQuery } from './projects.service';

const projectIdPipe = new UuidParamPipe('Project');

/** Projects HTTP API (IMPLEMENTATION_PLAN.md §4). Read needs `project:read`; changes need `project:manage`. */
@Controller('projects')
@RequirePermissions('project:read')
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @Get()
  list(@WorkspaceId() workspaceId: string, @Query(new ZodPipe(listProjectsQuerySchema)) query: ListProjectsQuery): Promise<Page<ProjectDto>> {
    return this.projects.list(workspaceId, query);
  }

  @Post()
  @RequirePermissions('project:manage')
  create(@Body(new ZodPipe(createProjectRequestSchema)) body: CreateProjectInput, @ReqContext() ctx: RequestContext): Promise<ProjectDto> {
    return this.projects.create(body, ctx);
  }

  @Get(':id')
  get(@WorkspaceId() workspaceId: string, @Param('id', projectIdPipe) id: string): Promise<ProjectDto> {
    return this.projects.get(workspaceId, id);
  }

  @Patch(':id')
  @RequirePermissions('project:manage')
  update(
    @Param('id', projectIdPipe) id: string,
    @Body(new ZodPipe(updateProjectRequestSchema)) body: UpdateProjectRequest,
    @ReqContext() ctx: RequestContext,
  ): Promise<ProjectDto> {
    return this.projects.update(id, body, ctx);
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermissions('project:manage')
  archive(@Param('id', projectIdPipe) id: string, @ReqContext() ctx: RequestContext): Promise<ProjectDto> {
    return this.projects.archive(id, ctx);
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermissions('project:manage')
  restore(@Param('id', projectIdPipe) id: string, @ReqContext() ctx: RequestContext): Promise<ProjectDto> {
    return this.projects.restore(id, ctx);
  }
}
