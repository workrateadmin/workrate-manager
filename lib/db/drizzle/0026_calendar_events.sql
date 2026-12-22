-- Tenant-scoped timed calendar entries. Existing Job date-only milestones are
-- intentionally not backfilled because they contain no safe time-of-day data.
CREATE TABLE IF NOT EXISTS "calendar_events" (
  "id" serial PRIMARY KEY NOT NULL,
  "company_id" integer NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "owner_user_id" text NOT NULL,
  "job_id" integer REFERENCES "jobs"("id") ON DELETE SET NULL,
  "customer_name" text NOT NULL,
  "title" text NOT NULL,
  "event_type" text NOT NULL DEFAULT 'other',
  "status" text NOT NULL DEFAULT 'scheduled',
  "starts_at" timestamptz NOT NULL,
  "ends_at" timestamptz NOT NULL,
  "location" text,
  "notes" text,
  "idempotency_key" text NOT NULL,
  "created_by_user_id" text NOT NULL,
  "updated_by_user_id" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "calendar_events_owner_idempotency_unique"
  ON "calendar_events" ("owner_user_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "calendar_events_owner_starts_at_idx"
  ON "calendar_events" ("owner_user_id", "starts_at");
CREATE INDEX IF NOT EXISTS "calendar_events_job_starts_at_idx"
  ON "calendar_events" ("job_id", "starts_at");
