-- Approval decision signal outbox (security review L4, docs/IMPLEMENTATION_PROGRESS.md).
-- A decision now commits before the Temporal signal is sent; signal_delivered_at stays NULL until the signal
-- is delivered (or no longer needed) so a failed signal is redelivered instead of lost.
-- Backfill: decisions recorded before this migration were signalled inside their transaction (the commit
-- happened only after a successful signal), so they are marked delivered at their decision time.
ALTER TABLE "approval_requests" ADD COLUMN "signal_delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD COLUMN "signal_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD COLUMN "signal_last_attempt_at" timestamp with time zone;--> statement-breakpoint
UPDATE "approval_requests" SET "signal_delivered_at" = "decided_at" WHERE "status" IN ('APPROVED', 'REJECTED');--> statement-breakpoint
CREATE INDEX "approval_requests_signal_pending_idx" ON "approval_requests" USING btree ("decided_at") WHERE "approval_requests"."status" in ('APPROVED', 'REJECTED') and "approval_requests"."signal_delivered_at" is null;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_decided_by_check" CHECK ("approval_requests"."status" not in ('APPROVED', 'REJECTED') or "approval_requests"."decided_by" is not null);