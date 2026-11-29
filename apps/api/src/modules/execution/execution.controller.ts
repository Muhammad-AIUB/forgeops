import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  IDEMPOTENCY_HEADER,
  listExecutionLogsQuerySchema,
  listExecutionsQuerySchema,
  startExecutionRequestSchema,
  type ExecutionDetailDto,
  type ExecutionSummaryDto,
  type Page,
  type StartExecutionRequest,
  type StartExecutionResponse,
} from '@forgeops/contracts';
import type { AuthUser, RequestContext } from '../../common/auth/auth-user';
import { CurrentUser, ReqContext, RequirePermissions } from '../../common/auth/decorators';
import { UuidParamPipe, ZodPipe } from '../../common/validation/zod.pipe';
import { ExecutionService, type ExecutionLogPage, type ListExecutionLogsQuery, type ListExecutionsQuery } from './execution.service';

/**
 * Execution API (IMPLEMENTATION_PLAN.md §4, API_DESIGN.md §5–7). Starting is asynchronous (202).
 * "Retry" is a new execution of the same version; there is no restart endpoint (EXECUTION_STATE_MACHINE.md §4).
 */
@Controller()
export class ExecutionController {
  constructor(private readonly executions: ExecutionService) {}

  @Post('workflows/:id/executions')
  @HttpCode(202)
  @RequirePermissions('execution:start')
  start(
    @Param('id', new UuidParamPipe('Workflow')) workflowId: string,
    @Body(new ZodPipe(startExecutionRequestSchema)) body: StartExecutionRequest,
    @Headers(IDEMPOTENCY_HEADER) idempotencyKey: string | undefined,
    @CurrentUser() user: AuthUser,
    @ReqContext() ctx: RequestContext,
  ): Promise<StartExecutionResponse> {
    return this.executions.start(workflowId, body, idempotencyKey, user, ctx);
  }

  @Get('executions')
  @RequirePermissions('execution:read')
  list(@Query(new ZodPipe(listExecutionsQuerySchema)) query: ListExecutionsQuery): Promise<Page<ExecutionSummaryDto>> {
    return this.executions.list(query);
  }

  @Get('executions/:id')
  @RequirePermissions('execution:read')
  get(@Param('id', new UuidParamPipe('Execution')) id: string): Promise<ExecutionDetailDto> {
    return this.executions.getDetail(id);
  }

  @Get('executions/:id/logs')
  @RequirePermissions('execution:read')
  logs(
    @Param('id', new UuidParamPipe('Execution')) id: string,
    @Query(new ZodPipe(listExecutionLogsQuerySchema)) query: ListExecutionLogsQuery,
  ): Promise<ExecutionLogPage> {
    return this.executions.listLogs(id, query);
  }

  @Post('executions/:id/cancel')
  @HttpCode(202)
  @RequirePermissions('execution:cancel')
  cancel(
    @Param('id', new UuidParamPipe('Execution')) id: string,
    @CurrentUser() user: AuthUser,
    @ReqContext() ctx: RequestContext,
  ): Promise<ExecutionDetailDto> {
    return this.executions.cancel(id, user, ctx);
  }
}
