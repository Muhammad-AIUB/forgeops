import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  approveRequestSchema,
  listApprovalsQuerySchema,
  listSignalDeliveriesQuerySchema,
  rejectRequestSchema,
  type ApprovalDto,
  type Page,
  type SignalDeliveryOverviewDto,
  type SignalRetryResultDto,
} from '@forgeops/contracts';
import type { z } from 'zod';
import type { AuthUser, RequestContext } from '../../common/auth/auth-user';
import { CurrentUser, ReqContext, RequirePermissions, WorkspaceId } from '../../common/auth/decorators';
import { UuidParamPipe, ZodPipe } from '../../common/validation/zod.pipe';
import { ApprovalsService, type ListApprovalsQuery, type ListSignalDeliveriesQuery } from './approvals.service';

/**
 * Approval center API (ADR-007, ADR-009, SECURITY_DESIGN.md §4). Everyone with `execution:read` may view;
 * deciding requires `execution:approve` (Owners) and is never allowed for the execution's initiator.
 * Signal delivery (L4.3): `system:read` may inspect undelivered decision signals; only `execution:approve`
 * may retry one, and a retry only redelivers the committed decision (it accepts no decision input).
 */
@Controller('approvals')
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get()
  @RequirePermissions('execution:read')
  list(@Query(new ZodPipe(listApprovalsQuerySchema)) query: ListApprovalsQuery, @CurrentUser() user: AuthUser): Promise<Page<ApprovalDto>> {
    return this.approvals.list(query, user);
  }

  // Declared before ':id' so the static path is not parsed as an approval id.
  @Get('signal-deliveries')
  @RequirePermissions('system:read')
  signalDeliveries(
    @WorkspaceId() workspaceId: string,
    @Query(new ZodPipe(listSignalDeliveriesQuerySchema)) query: ListSignalDeliveriesQuery,
  ): Promise<SignalDeliveryOverviewDto> {
    return this.approvals.listSignalDeliveries(workspaceId, query);
  }

  @Get(':id')
  @RequirePermissions('execution:read')
  get(@Param('id', new UuidParamPipe('Approval')) id: string, @CurrentUser() user: AuthUser): Promise<ApprovalDto> {
    return this.approvals.get(id, user);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequirePermissions('execution:approve')
  approve(
    @Param('id', new UuidParamPipe('Approval')) id: string,
    @Body(new ZodPipe(approveRequestSchema)) body: z.output<typeof approveRequestSchema>,
    @CurrentUser() user: AuthUser,
    @ReqContext() ctx: RequestContext,
  ): Promise<ApprovalDto> {
    return this.approvals.decide(id, { decision: 'APPROVED', comment: body.comment || undefined }, user, ctx);
  }

  @Post(':id/signal-delivery/retry')
  @HttpCode(200)
  @RequirePermissions('execution:approve')
  retrySignalDelivery(
    @Param('id', new UuidParamPipe('Approval')) id: string,
    @CurrentUser() user: AuthUser,
    @ReqContext() ctx: RequestContext,
  ): Promise<SignalRetryResultDto> {
    return this.approvals.retrySignalDelivery(id, user, ctx);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @RequirePermissions('execution:approve')
  reject(
    @Param('id', new UuidParamPipe('Approval')) id: string,
    @Body(new ZodPipe(rejectRequestSchema)) body: z.output<typeof rejectRequestSchema>,
    @CurrentUser() user: AuthUser,
    @ReqContext() ctx: RequestContext,
  ): Promise<ApprovalDto> {
    return this.approvals.decide(id, { decision: 'REJECTED', reason: body.reason }, user, ctx);
  }
}
