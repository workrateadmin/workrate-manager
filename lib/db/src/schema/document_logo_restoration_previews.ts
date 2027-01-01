import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";
import { companyLogoAssetsTable } from "./company_logo_assets";

export const documentLogoRestorationPreviewsTable = pgTable(
  "document_logo_restoration_previews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerUserId: text("owner_user_id").notNull(),
    companyId: integer("company_id")
      .notNull()
      .references(() => companiesTable.id, { onDelete: "restrict" }),
    logoAssetId: integer("logo_asset_id")
      .notNull()
      .references(() => companyLogoAssetsTable.id, { onDelete: "restrict" }),
    documentIds: jsonb("document_ids").$type<number[]>().notNull(),
    documentFingerprintSha256: text("document_fingerprint_sha256").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("document_logo_restoration_previews_owner_company_expiry_idx").on(
      table.ownerUserId,
      table.companyId,
      table.expiresAt,
    ),
    index("document_logo_restoration_previews_expiry_idx").on(table.expiresAt),
  ],
);
