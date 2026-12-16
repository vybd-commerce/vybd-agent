ALTER TABLE "oauth_tokens" ADD COLUMN "connected_at" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "oauth_tokens" SET "connected_at" = "created_at";--> statement-breakpoint
ALTER TABLE "oauth_tokens" ADD COLUMN "last_used_at" timestamp;--> statement-breakpoint
CREATE INDEX "oauth_codes_user_client_idx" ON "oauth_codes" USING btree ("user_id","client_id");--> statement-breakpoint
CREATE INDEX "oauth_tokens_user_client_idx" ON "oauth_tokens" USING btree ("user_id","client_id");
