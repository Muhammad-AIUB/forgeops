-- ADR-027: workspaces as the isolation boundary (reviewed by hand). Forward-only; no row is deleted or recreated.
-- Statement order: 1. workspaces table; 2. nullable workspace_id columns; 3. backfill every existing row into one
-- "Default workspace" (created only when the database already holds data); 4. NOT NULL, foreign keys inside the
-- Identity module, indexes; 5. per-workspace uniqueness for project slugs and open invitations.
-- The migrator applies every pending migration in one transaction, so a failure leaves the database unchanged.
-- Existing users keep their id, email, password, role and active flag; they simply all belong to the default
-- workspace, which is exactly the single shared workspace they had before.

CREATE TABLE "workspaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_name_check" CHECK (char_length(btrim("workspaces"."name")) between 1 and 100)
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "workspace_id" uuid;--> statement-breakpoint
ALTER TABLE "user_invitations" ADD COLUMN "workspace_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "workspace_id" uuid;--> statement-breakpoint
ALTER TABLE "workflows" ADD COLUMN "workspace_id" uuid;--> statement-breakpoint
ALTER TABLE "executions" ADD COLUMN "workspace_id" uuid;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD COLUMN "workspace_id" uuid;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "workspace_id" uuid;--> statement-breakpoint
-- Backfill. Before this migration the installation was one shared workspace, so every existing row (including every
-- existing audit event, which every Owner could already read) belongs to it. audit_events is append-only: its guard
-- trigger is disabled only for this one UPDATE, inside the migration transaction, and re-enabled right after; the
-- recorded facts (actor, action, target, outcome, metadata, time) are not changed.
DO $$
DECLARE
  legacy uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM "users") OR EXISTS (SELECT 1 FROM "projects") OR EXISTS (SELECT 1 FROM "workflows")
     OR EXISTS (SELECT 1 FROM "executions") OR EXISTS (SELECT 1 FROM "approval_requests")
     OR EXISTS (SELECT 1 FROM "user_invitations") OR EXISTS (SELECT 1 FROM "audit_events") THEN
    INSERT INTO "workspaces" ("name") VALUES ('Default workspace') RETURNING "id" INTO legacy;
    UPDATE "users" SET "workspace_id" = legacy;
    UPDATE "user_invitations" SET "workspace_id" = legacy;
    UPDATE "projects" SET "workspace_id" = legacy;
    UPDATE "workflows" SET "workspace_id" = legacy;
    UPDATE "executions" SET "workspace_id" = legacy;
    UPDATE "approval_requests" SET "workspace_id" = legacy;
    ALTER TABLE "audit_events" DISABLE TRIGGER "audit_events_append_only";
    UPDATE "audit_events" SET "workspace_id" = legacy;
    ALTER TABLE "audit_events" ENABLE TRIGGER "audit_events_append_only";
  END IF;
END
$$;
--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "user_invitations" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "workflows" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "executions" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "approval_requests" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_invitations" ADD CONSTRAINT "user_invitations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "users_workspace_id_idx" ON "users" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "workflows_workspace_updated_idx" ON "workflows" USING btree ("workspace_id","updated_at");--> statement-breakpoint
CREATE INDEX "executions_workspace_created_idx" ON "executions" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "approval_requests_workspace_status_idx" ON "approval_requests" USING btree ("workspace_id","status","requested_at");--> statement-breakpoint
CREATE INDEX "audit_events_workspace_occurred_idx" ON "audit_events" USING btree ("workspace_id","occurred_at");--> statement-breakpoint
-- Project slugs and open invitations become unique per workspace instead of globally: two workspaces may use the same
-- slug, and one workspace can never supersede another workspace's invitation. Existing rows already satisfy both.
ALTER TABLE "projects" DROP CONSTRAINT "projects_slug_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "projects_workspace_slug_uq" ON "projects" USING btree ("workspace_id","slug");--> statement-breakpoint
DROP INDEX "user_invitations_open_email_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "user_invitations_open_email_idx" ON "user_invitations" USING btree ("workspace_id","email") WHERE "user_invitations"."accepted_at" is null and "user_invitations"."revoked_at" is null;
