CREATE TABLE "assistant_preferences" (
  "owner_user_id" text PRIMARY KEY NOT NULL,
  "voice_replies_enabled" boolean DEFAULT false NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
