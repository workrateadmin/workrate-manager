import { integer, index, pgTable, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { companiesTable } from "./companies";
import { jobsTable } from "./jobs";

/** Tenant-owned calendar appointments. Job linkage is optional for standalone visits. */
export const calendarEventsTable = pgTable("calendar_events", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id, { onDelete: "cascade" }),
  ownerUserId: text("owner_user_id").notNull(),
  jobId: integer("job_id").references(() => jobsTable.id, { onDelete: "set null" }),
  customerName: text("customer_name").notNull(),
  title: text("title").notNull(),
  eventType: text("event_type").notNull().default("other"),
  status: text("status").notNull().default("scheduled"),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
  endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
  location: text("location"),
  notes: text("notes"),
  idempotencyKey: text("idempotency_key").notNull(),
  createdByUserId: text("created_by_user_id").notNull(),
  updatedByUserId: text("updated_by_user_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, table => [
  uniqueIndex("calendar_events_owner_idempotency_unique").on(table.ownerUserId, table.idempotencyKey),
  index("calendar_events_owner_starts_at_idx").on(table.ownerUserId, table.startsAt),
  index("calendar_events_job_starts_at_idx").on(table.jobId, table.startsAt),
]);

export const insertCalendarEventSchema = createInsertSchema(calendarEventsTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertCalendarEvent = z.infer<typeof insertCalendarEventSchema>;
export type CalendarEvent = typeof calendarEventsTable.$inferSelect;
