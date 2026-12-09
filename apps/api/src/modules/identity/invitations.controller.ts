import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  createInvitationRequestSchema,
  listInvitationsQuerySchema,
  type CreateInvitationRequest,
  type CreateInvitationResponse,
  type InvitationDto,
  type ListInvitationsQuery,
  type Page,
} from '@forgeops/contracts';
import { CurrentUser, ReqContext, RequirePermissions, WorkspaceId } from '../../common/auth/decorators';
import type { AuthUser, RequestContext } from '../../common/auth/auth-user';
import { UuidParamPipe, ZodPipe } from '../../common/validation/zod.pipe';
import { InvitationsService } from './invitations.service';

/**
 * Owner-side invitation management (ADR-026 §6). Owner only via `member:manage`, enforced by PermissionsGuard.
 * Every response carries `Cache-Control: no-store` (global security headers); only the create response holds the
 * raw token, and only once.
 */
@Controller('members/invitations')
@RequirePermissions('member:manage')
export class InvitationsController {
  constructor(private readonly invitations: InvitationsService) {}

  @Post()
  create(
    @Body(new ZodPipe(createInvitationRequestSchema)) body: CreateInvitationRequest,
    @CurrentUser() user: AuthUser,
    @ReqContext() ctx: RequestContext,
  ): Promise<CreateInvitationResponse> {
    return this.invitations.create(body, user, ctx);
  }

  @Get()
  list(@WorkspaceId() workspaceId: string, @Query(new ZodPipe(listInvitationsQuerySchema)) query: ListInvitationsQuery): Promise<Page<InvitationDto>> {
    return this.invitations.list(workspaceId, query);
  }

  @Post(':id/revoke')
  @HttpCode(200)
  revoke(
    @Param('id', new UuidParamPipe('Invitation')) id: string,
    @CurrentUser() user: AuthUser,
    @ReqContext() ctx: RequestContext,
  ): Promise<InvitationDto> {
    return this.invitations.revoke(id, user, ctx);
  }
}
