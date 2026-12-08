CREATE TABLE "products" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brand_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"materials" text DEFAULT '' NOT NULL,
	"dimensions" text DEFAULT '' NOT NULL,
	"weight" text DEFAULT '' NOT NULL,
	"target_unit_cost_cents" integer,
	"target_moq" integer,
	"target_retail_price_cents" integer,
	"reference_links" text[] DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "products_unit_cost_check" CHECK ("products"."target_unit_cost_cents" >= 0),
	CONSTRAINT "products_moq_check" CHECK ("products"."target_moq" > 0),
	CONSTRAINT "products_retail_price_check" CHECK ("products"."target_retail_price_cents" >= 0)
);
--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "products_brand_name_idx" ON "products" USING btree ("brand_id",lower("name"));