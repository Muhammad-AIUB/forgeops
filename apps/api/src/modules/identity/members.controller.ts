import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  createMemberRequestSchema,
  listMembersQuerySchema,
  updateMemberRequestSchema,
  type CreateMemberRequest,
  type Page,
  type UpdateMemberRequest,
  type UserDto,
} from '@forgeops/contracts';
import { CurrentUser, ReqContext, RequirePermissions, WorkspaceId } from '../../common/auth/decorators';
import type { AuthUser, RequestContext } from '../../common/auth/auth-user';
import { UuidParamPipe, ZodPipe } from '../../common/validation/zod.pipe';
import { MembersService, type ListMembersQuery } from './members.service';

/** Team and role management (Feature 02). Owner only via `member:manage`, enforced by PermissionsGuard. */
@Controller('members')
@RequirePermissions('member:manage')
export class MembersController {
  constructor(private readonly members: MembersService) {}

  @Get()
  list(@WorkspaceId() workspaceId: string, @Query(new ZodPipe(listMembersQuerySchema)) query: ListMembersQuery): Promise<Page<UserDto>> {
    return this.members.list(workspaceId, query);
  }

  @Post()
  create(@Body(new ZodPipe(createMemberRequestSchema)) body: CreateMemberRequest, @ReqContext() ctx: RequestContext): Promise<UserDto> {
    return this.members.create(body, ctx);
  }

  @Patch(':id')
  update(
    @Param('id', new UuidParamPipe('Member')) id: string,
    @Body(new ZodPipe(updateMemberRequestSchema)) body: UpdateMemberRequest,
    @ReqContext() ctx: RequestContext,
  ): Promise<UserDto> {
    return this.members.update(id, body, ctx);
  }

  @Post(':id/deactivate')
  @HttpCode(200)
  deactivate(
    @Param('id', new UuidParamPipe('Member')) id: string,
    @CurrentUser() user: AuthUser,
    @ReqContext() ctx: RequestContext,
  ): Promise<UserDto> {
    return this.members.deactivate(id, user, ctx);
  }

  @Post(':id/reactivate')
  @HttpCode(200)
  reactivate(@Param('id', new UuidParamPipe('Member')) id: string, @ReqContext() ctx: RequestContext): Promise<UserDto> {
    return this.members.reactivate(id, ctx);
  }
}
