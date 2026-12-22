import { eq } from "drizzle-orm";
import { db, assistantPreferencesTable } from "@workspace/db";

export async function getVoiceReplyPreference(ownerUserId: string) {
  const [preference] = await db
    .select({ voiceRepliesEnabled: assistantPreferencesTable.voiceRepliesEnabled })
    .from(assistantPreferencesTable)
    .where(eq(assistantPreferencesTable.ownerUserId, ownerUserId))
    .limit(1);
  return { voiceRepliesEnabled: preference?.voiceRepliesEnabled ?? false };
}

export async function setVoiceReplyPreference(ownerUserId: string, enabled: boolean) {
  await db
    .insert(assistantPreferencesTable)
    .values({ ownerUserId, voiceRepliesEnabled: enabled })
    .onConflictDoUpdate({
      target: assistantPreferencesTable.ownerUserId,
      set: { voiceRepliesEnabled: enabled, updatedAt: new Date() },
    });
  return { voiceRepliesEnabled: enabled };
}
