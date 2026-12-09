import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  IDEMPOTENCY_HEADER,
  listExecutionLogsQuerySchema,
  listExecutionsQuerySchema,
  startExecutionRequestSchema,
  type ExecutionDetailDto,
  type ExecutionReconciliationDto,
  type ExecutionSummaryDto,
  type Page,
  type StartExecutionRequest,
  type StartExecutionResponse,
} from '@forgeops/contracts';
import type { AuthUser, RequestContext } from '../../common/auth/auth-user';
import { CurrentUser, ReqContext, RequirePermissions, WorkspaceId } from '../../common/auth/decorators';
import { UuidParamPipe, ZodPipe } from '../../common/validation/zod.pipe';
import { ExecutionReconciliationService } from './execution-reconciliation.service';
import { ExecutionService, type ExecutionLogPage, type ListExecutionLogsQuery, type ListExecutionsQuery } from './execution.service';

/**
 * Execution API (IMPLEMENTATION_PLAN.md §4, API_DESIGN.md §5–7). Starting is asynchronous (202).
 * "Retry" is a new execution of the same version; there is no restart endpoint (EXECUTION_STATE_MACHINE.md §4).
 */
@Controller()
export class ExecutionController {
  constructor(
    private readonly executions: ExecutionService,
    private readonly reconciliation: ExecutionReconciliationService,
  ) {}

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
  list(@WorkspaceId() workspaceId: string, @Query(new ZodPipe(listExecutionsQuerySchema)) query: ListExecutionsQuery): Promise<Page<ExecutionSummaryDto>> {
    return this.executions.list(workspaceId, query);
  }

  @Get('executions/:id')
  @RequirePermissions('execution:read')
  get(@WorkspaceId() workspaceId: string, @Param('id', new UuidParamPipe('Execution')) id: string): Promise<ExecutionDetailDto> {
    return this.executions.getDetail(workspaceId, id);
  }

  @Get('executions/:id/logs')
  @RequirePermissions('execution:read')
  logs(
    @WorkspaceId() workspaceId: string,
    @Param('id', new UuidParamPipe('Execution')) id: string,
    @Query(new ZodPipe(listExecutionLogsQuerySchema)) query: ListExecutionLogsQuery,
  ): Promise<ExecutionLogPage> {
    return this.executions.listLogs(workspaceId, id, query);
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

  /**
   * Orchestration reconciliation on request (ADR-023): inspects the execution's workflow now and applies the
   * same evidence rules as the Control Plane Worker scan. Requires the dedicated `execution:reconcile`
   * permission (Owners only, L4.5); `execution:cancel` alone does not grant it. Never starts a workflow and never
   * changes approval decisions.
   */
  @Post('executions/:id/reconcile')
  @HttpCode(200)
  @RequirePermissions('execution:reconcile')
  async reconcile(
    @WorkspaceId() workspaceId: string,
    @Param('id', new UuidParamPipe('Execution')) id: string,
    @ReqContext() ctx: RequestContext,
  ): Promise<ExecutionReconciliationDto> {
    // Only an execution of the caller's workspace can be reconciled; any other is 404 like a missing one (ADR-027).
    await this.executions.findInWorkspace(workspaceId, id);
    return this.reconciliation.reconcileExecution(id, { source: 'operator', actor: ctx.actor, requestId: ctx.requestId });
  }
}
