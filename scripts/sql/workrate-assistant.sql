-- Explicit, additive migration. NEVER run automatically at application startup.
-- Apply only to the intended database after backup/review and environment verification.
BEGIN;
CREATE TABLE IF NOT EXISTS assistant_sessions (
  id text PRIMARY KEY,
  owner_user_id text NOT NULL,
  company_id integer NOT NULL,
  state jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assistant_sessions_owner_updated
  ON assistant_sessions (owner_user_id, updated_at);
CREATE TABLE IF NOT EXISTS assistant_actions (
  id text PRIMARY KEY,
  session_id text NOT NULL REFERENCES assistant_sessions(id),
  owner_user_id text NOT NULL,
  action text NOT NULL,
  record_type text,
  record_id integer,
  approval text NOT NULL,
  outcome text NOT NULL,
  request_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS assistant_actions_request
  ON assistant_actions (session_id, request_id);
COMMIT;
