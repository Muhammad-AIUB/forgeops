import { Controller, Get, Query } from '@nestjs/common';
import { listAuditEventsQuerySchema, type AuditEventDto, type Page } from '@forgeops/contracts';
import { RequirePermissions, WorkspaceId } from '../../common/auth/decorators';
import { ZodPipe } from '../../common/validation/zod.pipe';
import { AuditQueryService, type ListAuditEventsQuery } from './audit-query.service';

/** Audit history (Feature 11). Read-only by design: no update or delete endpoint exists. */
@Controller('audit-events')
@RequirePermissions('audit:read')
export class AuditController {
  constructor(private readonly query: AuditQueryService) {}

  @Get()
  list(@WorkspaceId() workspaceId: string, @Query(new ZodPipe(listAuditEventsQuerySchema)) query: ListAuditEventsQuery): Promise<Page<AuditEventDto>> {
    return this.query.list(workspaceId, query);
  }
}
