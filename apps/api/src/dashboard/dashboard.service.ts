import { Injectable } from '@nestjs/common';
import type { DashboardSummaryDto } from '@forgeops/contracts';
import { ApprovalsService } from '../modules/approvals/approvals.service';
import { ExecutionService } from '../modules/execution/execution.service';
import { WorkflowPublicService } from '../modules/workflow/workflow-public.service';
import { SystemService } from '../system/system.service';

const TREND_DAYS = 14;
const RECENT_LIMIT = 8;

/**
 * Dashboard read model (Feature 03). Composes module public interfaces only; it owns no tables and
 * never reads another module's tables (ADR-003). Every number comes from live data.
 * Status definitions follow the execution state machine: "running" = QUEUED + RUNNING +
 * WAITING_FOR_APPROVAL + CANCELLING; "succeeded" = COMPLETED; "failed" = FAILED + TIMED_OUT.
 */
@Injectable()
export class DashboardService {
  constructor(
    private readonly workflows: WorkflowPublicService,
    private readonly executions: ExecutionService,
    private readonly approvals: ApprovalsService,
    private readonly system: SystemService,
  ) {}

  async summary(): Promise<DashboardSummaryDto> {
    const [workflowCounts, byStatus, trend, recentExecutions, recentFailures, pendingApprovals, health] = await Promise.all([
      this.workflows.countWorkflows(),
      this.executions.getStatusCounts(),
      this.executions.getDailyTrend(TREND_DAYS),
      this.executions.listRecent(RECENT_LIMIT),
      this.executions.listRecent(RECENT_LIMIT, true),
      this.approvals.countPending(),
      this.system.health(),
    ]);
    const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
    return {
      generatedAt: new Date().toISOString(),
      workflows: workflowCounts,
      executions: {
        total,
        byStatus,
        running: byStatus.QUEUED + byStatus.RUNNING + byStatus.WAITING_FOR_APPROVAL + byStatus.CANCELLING,
        succeeded: byStatus.COMPLETED,
        failed: byStatus.FAILED + byStatus.TIMED_OUT,
      },
      pendingApprovals,
      trend,
      recentExecutions,
      recentFailures,
      health: health.status,
    };
  }
}
