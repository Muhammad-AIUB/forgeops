-- Draft revision for optimistic concurrency (docs/API_DESIGN.md, IMPLEMENTATION_PROGRESS.md).
-- Existing rows (drafts and published versions) start at revision 1. ADD COLUMN with a constant default
-- does not rewrite or UPDATE rows, so the published-version immutability trigger is not fired.
ALTER TABLE "workflow_versions" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_revision_check" CHECK ("workflow_versions"."revision" >= 1);