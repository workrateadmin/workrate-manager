CREATE TABLE "company_logo_assets" (
  "id" serial PRIMARY KEY NOT NULL,
  "public_id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "owner_user_id" text NOT NULL,
  "company_id" integer NOT NULL,
  "object_path" text NOT NULL,
  "content_type" text NOT NULL,
  "file_size_bytes" integer NOT NULL,
  "sha256" text NOT NULL,
  "created_by_user_id" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "company_logo_assets_company_id_companies_id_fk"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE UNIQUE INDEX "company_logo_assets_public_id_unique"
  ON "company_logo_assets" USING btree ("public_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "company_logo_assets_object_path_unique"
  ON "company_logo_assets" USING btree ("object_path");
--> statement-breakpoint
CREATE INDEX "company_logo_assets_owner_company_idx"
  ON "company_logo_assets" USING btree ("owner_user_id", "company_id");
--> statement-breakpoint
CREATE TABLE "document_logo_restorations" (
  "id" serial PRIMARY KEY NOT NULL,
  "quote_id" integer NOT NULL,
  "owner_user_id" text NOT NULL,
  "company_id" integer NOT NULL,
  "logo_asset_id" integer NOT NULL,
  "actor_user_id" text NOT NULL,
  "previous_branding_snapshot_sha256" text NOT NULL,
  "document_status_at_restore" text NOT NULL,
  "proposal_status_at_restore" text,
  "accepted_at_at_restore" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "document_logo_restorations_quote_id_quotes_id_fk"
    FOREIGN KEY ("quote_id") REFERENCES "quotes"("id") ON DELETE RESTRICT,
  CONSTRAINT "document_logo_restorations_company_id_companies_id_fk"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT,
  CONSTRAINT "document_logo_restorations_logo_asset_id_company_logo_assets_id_fk"
    FOREIGN KEY ("logo_asset_id") REFERENCES "company_logo_assets"("id") ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE INDEX "document_logo_restorations_quote_latest_idx"
  ON "document_logo_restorations" USING btree ("quote_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX "document_logo_restorations_owner_company_idx"
  ON "document_logo_restorations" USING btree ("owner_user_id", "company_id");
