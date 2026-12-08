ALTER TABLE "brands" ADD COLUMN "builder_owner_transfer_id" uuid;--> statement-breakpoint
ALTER TABLE "brands" ADD COLUMN "pending_builder_ownership" jsonb;