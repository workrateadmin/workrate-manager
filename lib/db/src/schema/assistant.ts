import { pgTable, text, timestamp, jsonb, index, uniqueIndex, integer } from "drizzle-orm/pg-core";

/** Tenant-private assistant history; business records remain their own source of truth. */
export const assistantSessionsTable = pgTable("assistant_sessions", {
  id: text("id").primaryKey(),
  ownerUserId: text("owner_user_id").notNull(),
  companyId: integer("company_id").notNull(),
  state: jsonb("state").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("assistant_sessions_owner_updated").on(table.ownerUserId, table.updatedAt)]);

/** Payloads/transcripts deliberately excluded: audit only identity, decision and outcome. */
export const assistantActionsTable = pgTable("assistant_actions", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull().references(() => assistantSessionsTable.id),
  ownerUserId: text("owner_user_id").notNull(),
  action: text("action").notNull(),
  recordType: text("record_type"),
  recordId: integer("record_id"),
  approval: text("approval").notNull(),
  outcome: text("outcome").notNull(),
  requestId: text("request_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [uniqueIndex("assistant_actions_request").on(table.sessionId, table.requestId)]);
