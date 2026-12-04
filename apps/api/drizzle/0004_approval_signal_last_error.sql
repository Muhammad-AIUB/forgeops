-- Approval signal delivery observability (L4.3, docs/FAILURE_HANDLING.md).
-- Stable code of the latest failed signal attempt, so an outage (TEMPORAL_UNAVAILABLE) can be told apart from a
-- workflow that no longer exists (WORKFLOW_UNAVAILABLE) without logging or storing Temporal error text.
-- Additive and nullable: existing rows keep NULL (no failure recorded); no backfill, no rewrite of the table.
ALTER TABLE "approval_requests" ADD COLUMN "signal_last_error" text;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_signal_last_error_check" CHECK ("approval_requests"."signal_last_error" is null or "approval_requests"."signal_last_error" in ('TEMPORAL_UNAVAILABLE', 'WORKFLOW_UNAVAILABLE', 'EXECUTION_NOT_FOUND', 'UNKNOWN'));