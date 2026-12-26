-- Driver outreach pipeline (admin panel → Driver outreach).
-- Admins now work each imported lead: an outreach status they set, an owner, a next follow-up,
-- and a timeline of calls, WhatsApps, notes and status changes. Leads can also be added by hand
-- (no upload), and are linked to the driver account they turn into.
-- Safe to re-run.

ALTER TABLE driver_reconciliation_rows
  ADD COLUMN IF NOT EXISTS outreach_status VARCHAR(30) NOT NULL DEFAULT 'new',
  ADD COLUMN IF NOT EXISTS assigned_to UUID REFERENCES admin_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS next_follow_up_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_contacted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS contact_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS closed_reason TEXT,
  ADD COLUMN IF NOT EXISTS status_changed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS driver_id UUID REFERENCES drivers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'import';

-- Leads added by hand have no upload.
ALTER TABLE driver_reconciliation_rows ALTER COLUMN upload_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_outreach_status') THEN
    ALTER TABLE driver_reconciliation_rows ADD CONSTRAINT chk_outreach_status CHECK (outreach_status IN
      ('new', 'contacted', 'interested', 'follow_up', 'not_reachable', 'not_interested', 'invalid', 'converted'));
  END IF;
END $$;

-- The old e-mail check refused ordinary addresses such as a-b@x.com or a+b@x.com, and one such row
-- failed a whole import. Keep a plain shape check instead.
ALTER TABLE driver_reconciliation_rows DROP CONSTRAINT IF EXISTS chk_email_format;
ALTER TABLE driver_reconciliation_rows ADD CONSTRAINT chk_email_format
  CHECK (mail IS NULL OR mail ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$');

CREATE INDEX IF NOT EXISTS idx_outreach_status ON driver_reconciliation_rows (outreach_status);
CREATE INDEX IF NOT EXISTS idx_outreach_assigned ON driver_reconciliation_rows (assigned_to);
CREATE INDEX IF NOT EXISTS idx_outreach_follow_up ON driver_reconciliation_rows (next_follow_up_at)
  WHERE next_follow_up_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS driver_outreach_events (
  id BIGSERIAL PRIMARY KEY,
  lead_id INTEGER NOT NULL REFERENCES driver_reconciliation_rows(id) ON DELETE CASCADE,
  admin_id UUID REFERENCES admin_users(id) ON DELETE SET NULL,
  admin_name VARCHAR(255),
  -- created | edited | call | whatsapp | note | status | assignment | follow_up | signup
  kind VARCHAR(20) NOT NULL,
  outcome VARCHAR(30),
  from_status VARCHAR(30),
  to_status VARCHAR(30),
  body TEXT,
  meta JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_outreach_events_lead ON driver_outreach_events (lead_id, created_at DESC);

-- Backfill: link leads to the driver account with the same phone, and mark finished signups.
UPDATE driver_reconciliation_rows r
   SET driver_id = d.id
  FROM drivers d
 WHERE r.driver_id IS NULL AND r.phone IS NOT NULL
   AND d.phone_number = r.phone AND d.is_deleted = false;

UPDATE driver_reconciliation_rows
   SET outreach_status = 'converted', status_changed_at = COALESCE(status_changed_at, NOW())
 WHERE outreach_status <> 'converted'
   AND has_account = true
   AND (is_onboarded = true OR UPPER(COALESCE(onboarding_status, '')) IN ('ONBOARDING_COMPLETED', 'SUBSCRIPTION_ACTIVE', 'ACTIVE'));
