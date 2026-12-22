import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/** Per-user Assistant preferences, kept separate from company-wide settings. */
export const assistantPreferencesTable = pgTable("assistant_preferences", {
  ownerUserId: text("owner_user_id").primaryKey(),
  voiceRepliesEnabled: boolean("voice_replies_enabled").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const insertAssistantPreferenceSchema = createInsertSchema(assistantPreferencesTable).omit({
  updatedAt: true,
});
export type InsertAssistantPreference = z.infer<typeof insertAssistantPreferenceSchema>;
export type AssistantPreference = typeof assistantPreferencesTable.$inferSelect;
