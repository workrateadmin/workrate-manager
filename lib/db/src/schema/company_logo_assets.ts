import {
  pgTable,
  serial,
  integer,
  text,
  uuid,
  timestamp,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";
import { quotesTable } from "./quotes";

/**
 * Server-registered company logo objects. A URL or document snapshot alone is
 * never treated as proof that an object belongs to a tenant.
 */
export const companyLogoAssetsTable = pgTable(
  "company_logo_assets",
  {
    id: serial("id").primaryKey(),
    publicId: uuid("public_id").notNull().defaultRandom(),
    ownerUserId: text("owner_user_id").notNull(),
    companyId: integer("company_id")
      .notNull()
      .references(() => companiesTable.id, { onDelete: "restrict" }),
    objectPath: text("object_path").notNull(),
    contentType: text("content_type").notNull(),
    fileSizeBytes: integer("file_size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("company_logo_assets_public_id_unique").on(table.publicId),
    uniqueIndex("company_logo_assets_object_path_unique").on(table.objectPath),
    index("company_logo_assets_owner_company_idx").on(
      table.ownerUserId,
      table.companyId,
    ),
  ],
);

/**
 * Append-only record of an owner explicitly restoring the logo used by a saved
 * quote or invoice. It does not rewrite the issued document or its snapshot.
 */
export const documentLogoRestorationsTable = pgTable(
  "document_logo_restorations",
  {
    id: serial("id").primaryKey(),
    quoteId: integer("quote_id")
      .notNull()
      .references(() => quotesTable.id, { onDelete: "restrict" }),
    ownerUserId: text("owner_user_id").notNull(),
    companyId: integer("company_id")
      .notNull()
      .references(() => companiesTable.id, { onDelete: "restrict" }),
    logoAssetId: integer("logo_asset_id")
      .notNull()
      .references(() => companyLogoAssetsTable.id, { onDelete: "restrict" }),
    actorUserId: text("actor_user_id").notNull(),
    previousBrandingSnapshotSha256: text("previous_branding_snapshot_sha256")
      .notNull(),
    documentStatusAtRestore: text("document_status_at_restore").notNull(),
    proposalStatusAtRestore: text("proposal_status_at_restore"),
    acceptedAtAtRestore: timestamp("accepted_at_at_restore", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("document_logo_restorations_quote_latest_idx").on(
      table.quoteId,
      table.createdAt,
      table.id,
    ),
    index("document_logo_restorations_owner_company_idx").on(
      table.ownerUserId,
      table.companyId,
    ),
  ],
);
