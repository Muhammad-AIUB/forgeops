-- ADR-026 Phase 1: invitation table and users email normalisation check (reviewed by hand).
-- Statement order (ADR-026 §12): 1. preflight on users.email; 2. user_invitations with its checks and indexes;
-- 3. users_email_normalized_check.
-- The migrator applies every pending migration in one transaction, so a failed preflight rolls back the whole run:
-- nothing is created, no constraint is added, no row changes and the migration is not recorded as applied.
-- The preflight never normalises, rewrites or deletes emails, and its message gives only the count (no addresses).
-- To find offending rows (operator, read-only): SELECT id, email FROM users WHERE email <> lower(btrim(email));

DO $$
DECLARE
  bad_count bigint;
BEGIN
  SELECT count(*) INTO bad_count FROM "users" WHERE "email" <> lower(btrim("email"));
  IF bad_count > 0 THEN
    RAISE EXCEPTION 'ADR-026 preflight failed: % users have a non-normalised email. No changes were made.', bad_count;
  END IF;
END
$$;
--> statement-breakpoint
CREATE TABLE "user_invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"display_name" text,
	"role" text NOT NULL,
	"token_hash" text NOT NULL,
	"invited_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"accepted_user_id" uuid,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" uuid,
	"revoked_reason" text,
	CONSTRAINT "user_invitations_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "user_invitations_email_normalized_check" CHECK ("user_invitations"."email" = lower(btrim("user_invitations"."email"))),
	CONSTRAINT "user_invitations_role_check" CHECK ("user_invitations"."role" in ('OWNER', 'OPERATOR')),
	CONSTRAINT "user_invitations_revoked_reason_check" CHECK ("user_invitations"."revoked_reason" in ('owner_revoked', 'superseded')),
	CONSTRAINT "user_invitations_not_accepted_and_revoked_check" CHECK (not ("user_invitations"."accepted_at" is not null and "user_invitations"."revoked_at" is not null)),
	CONSTRAINT "user_invitations_accepted_user_check" CHECK ("user_invitations"."accepted_at" is null or "user_invitations"."accepted_user_id" is not null),
	CONSTRAINT "user_invitations_revoked_by_check" CHECK ("user_invitations"."revoked_at" is null or ("user_invitations"."revoked_by_user_id" is not null and "user_invitations"."revoked_reason" is not null))
);
--> statement-breakpoint
ALTER TABLE "user_invitations" ADD CONSTRAINT "user_invitations_invited_by_user_id_users_id_fk" FOREIGN KEY ("invited_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_invitations" ADD CONSTRAINT "user_invitations_accepted_user_id_users_id_fk" FOREIGN KEY ("accepted_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_invitations" ADD CONSTRAINT "user_invitations_revoked_by_user_id_users_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_invitations_open_email_idx" ON "user_invitations" USING btree ("email") WHERE "user_invitations"."accepted_at" is null and "user_invitations"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "user_invitations_invited_by_user_id_idx" ON "user_invitations" USING btree ("invited_by_user_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_email_normalized_check" CHECK ("users"."email" = lower(btrim("users"."email")));