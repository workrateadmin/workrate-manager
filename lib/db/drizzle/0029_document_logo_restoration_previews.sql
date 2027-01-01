CREATE TABLE "document_logo_restoration_previews" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "owner_user_id" text NOT NULL,
  "company_id" integer NOT NULL,
  "logo_asset_id" integer NOT NULL,
  "document_ids" jsonb NOT NULL,
  "document_fingerprint_sha256" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "used_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "document_logo_restoration_previews_company_id_companies_id_fk"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT,
  CONSTRAINT "document_logo_restoration_previews_logo_asset_id_company_logo_assets_id_fk"
    FOREIGN KEY ("logo_asset_id") REFERENCES "company_logo_assets"("id") ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE INDEX "document_logo_restoration_previews_owner_company_expiry_idx"
  ON "document_logo_restoration_previews" USING btree ("owner_user_id", "company_id", "expires_at");
--> statement-breakpoint
CREATE INDEX "document_logo_restoration_previews_expiry_idx"
  ON "document_logo_restoration_previews" USING btree ("expires_at");
