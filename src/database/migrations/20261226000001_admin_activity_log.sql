-- One activity log for every admin action.
--
-- Finance already writes every money action to admin_audit_logs (20261224000004_finance_core.sql),
-- append-only. The admin backend now records all other admin actions (approvals, blocks, role
-- changes, pricing edits, ...) in the same table, so there is one place to see who did what and when.
--
-- Additive only: nullable columns and indexes. Safe to run more than once. Existing finance rows
-- keep module = NULL, which the reader shows as "finance".

ALTER TABLE admin_audit_logs
  ADD COLUMN IF NOT EXISTS module        VARCHAR(40),   -- drivers | customers | roles | admins | pricing | ...
  ADD COLUMN IF NOT EXISTS summary       TEXT,          -- "Blocked driver Ravi Kumar (T2D0042)"
  ADD COLUMN IF NOT EXISTS entity_label  TEXT,          -- readable name of the record at the time
  ADD COLUMN IF NOT EXISTS admin_name    VARCHAR(255),  -- the admin's name at the time (survives renames/deletes)
  ADD COLUMN IF NOT EXISTS metadata      JSONB;         -- method, route, status, request id, redacted request body

CREATE INDEX IF NOT EXISTS idx_admin_audit_module ON admin_audit_logs (module, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_action ON admin_audit_logs (action, created_at DESC);
