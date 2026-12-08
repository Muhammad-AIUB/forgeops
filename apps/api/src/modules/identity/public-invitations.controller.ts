import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import {
  acceptInvitationRequestSchema,
  previewInvitationRequestSchema,
  type AcceptInvitationRequest,
  type AcceptInvitationResponse,
  type InvitationPreviewDto,
  type PreviewInvitationRequest,
} from '@forgeops/contracts';
import { Public, ReqContext } from '../../common/auth/decorators';
import type { RequestContext } from '../../common/auth/auth-user';
import { ZodPipe } from '../../common/validation/zod.pipe';
import { InvitationAcceptanceService } from './invitation-acceptance.service';
import { InvitationThrottlerGuard } from './invitation-throttler.guard';

/**
 * Public invitation endpoints (ADR-026 §6). No session is needed; CsrfGuard still applies to both POSTs, and
 * InvitationThrottlerGuard limits them per client IP and per token. The token travels only in the request body.
 * Every response carries `Cache-Control: no-store` (global security headers) and never contains the token or its hash.
 */
@Public()
@UseGuards(InvitationThrottlerGuard)
@Controller('auth/invitations')
export class PublicInvitationsController {
  constructor(private readonly acceptance: InvitationAcceptanceService) {}

  @Post('preview')
  @HttpCode(200)
  preview(@Body(new ZodPipe(previewInvitationRequestSchema)) body: PreviewInvitationRequest): Promise<InvitationPreviewDto> {
    return this.acceptance.preview(body.token);
  }

  /** 201 `{ email }`. No session is created: the invitee signs in through `/auth/login` (ADR-026 §7, owner decision 4). */
  @Post('accept')
  accept(
    @Body(new ZodPipe(acceptInvitationRequestSchema)) body: AcceptInvitationRequest,
    @ReqContext() ctx: RequestContext,
  ): Promise<AcceptInvitationResponse> {
    return this.acceptance.accept(body, ctx.requestId);
  }
}
