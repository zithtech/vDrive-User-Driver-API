-- ============================================================================
-- SOS handling: who is handling an alert, why it happened, what was done.
-- Run this against your PostgreSQL database BEFORE deploying the matching API.
-- Safe to run more than once.
-- ============================================================================

-- 1. Handling details on the alert itself
ALTER TABLE sos_events
  ADD COLUMN IF NOT EXISTS acknowledged_by   TEXT,          -- admin_users.id of the admin handling it
  ADD COLUMN IF NOT EXISTS acknowledged_at   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reason            VARCHAR(40),   -- medical | accident | safety_threat | harassment | vehicle_issue | trip_dispute | false_alarm | other
  ADD COLUMN IF NOT EXISTS actions_taken     TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS resolution_notes  TEXT,
  ADD COLUMN IF NOT EXISTS resolved_by       TEXT,          -- admin_users.id, or the driver/user id when they cancelled it themselves
  ADD COLUMN IF NOT EXISTS resolved_by_type  VARCHAR(20);   -- admin | driver | customer

-- 2. Activity log (timeline) for each alert.
--    sos_id copies the type of sos_events.id so the foreign key always matches.
DO $$
DECLARE
  id_type TEXT;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod)
    INTO id_type
    FROM pg_attribute a
   WHERE a.attrelid = 'sos_events'::regclass
     AND a.attname = 'id';

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS sos_event_logs (
       id          BIGSERIAL PRIMARY KEY,
       sos_id      %s NOT NULL REFERENCES sos_events(id) ON DELETE CASCADE,
       actor_type  VARCHAR(20) NOT NULL,   -- admin | driver | customer | system
       actor_id    TEXT,
       action      VARCHAR(30) NOT NULL,   -- TRIGGERED | ACKNOWLEDGED | TAKEN_OVER | NOTE | RESOLVED | CANCELLED
       note        TEXT,
       meta        JSONB,
       created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
     )',
    id_type
  );
END $$;

CREATE INDEX IF NOT EXISTS idx_sos_event_logs_sos_id ON sos_event_logs (sos_id, created_at);
