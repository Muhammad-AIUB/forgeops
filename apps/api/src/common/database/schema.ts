// Aggregates every module's own schema file for the Drizzle client and for tests.
// Each module owns its tables (ADR-003, ADR-014); no module imports another module's schema.
export * from '../../modules/identity/identity.schema';
export * from '../../modules/audit/audit.schema';
export * from '../../modules/notifications/notifications.schema';
export * from '../../modules/projects/projects.schema';
export * from '../../modules/workflow/workflow.schema';
export * from '../../modules/execution/execution.schema';
export * from '../../modules/approvals/approvals.schema';
