-- ================================================================
-- Support call desk: every phone call with a driver / rider, and callbacks the team owes.
-- Phase 1 is logged by admins. The provider_* columns are for a telephony provider
-- (e.g. Exotel) later, so its webhooks can write into the same table.
-- Safe to run more than once.
-- ================================================================

CREATE TABLE IF NOT EXISTS support_callbacks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  party_type VARCHAR(10) NOT NULL CHECK (party_type IN ('driver', 'user', 'unknown')),
  driver_id UUID NULL REFERENCES drivers(id) ON DELETE SET NULL,
  user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  phone_number VARCHAR(20) NOT NULL,
  caller_name VARCHAR(120) NULL,
  reason VARCHAR(50) NOT NULL DEFAULT 'general',
  notes TEXT NULL,
  priority VARCHAR(10) NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high')),
  due_at TIMESTAMPTZ NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TIMESTAMPTZ NULL,
  assigned_to UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  created_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  source_call_id UUID NULL,
  completed_at TIMESTAMPTZ NULL,
  completed_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  cancel_reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS support_calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  direction VARCHAR(10) NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  party_type VARCHAR(10) NOT NULL CHECK (party_type IN ('driver', 'user', 'unknown')),
  driver_id UUID NULL REFERENCES drivers(id) ON DELETE SET NULL,
  user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  phone_number VARCHAR(20) NOT NULL,
  caller_name VARCHAR(120) NULL,
  reason VARCHAR(50) NOT NULL DEFAULT 'general',
  -- in_progress: placed through the provider and still waiting for the agent to record the result.
  outcome VARCHAR(20) NOT NULL CHECK (outcome IN ('in_progress', 'resolved', 'follow_up', 'no_answer', 'busy', 'wrong_number', 'escalated')),
  duration_seconds INTEGER NULL CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  notes TEXT NULL,
  trip_code VARCHAR(50) NULL,
  ticket_id UUID NULL,
  callback_id UUID NULL REFERENCES support_callbacks(id) ON DELETE SET NULL,
  handled_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- Phase 2 (telephony provider)
  provider VARCHAR(20) NULL,
  provider_call_id VARCHAR(100) NULL UNIQUE,
  recording_url TEXT NULL,
  provider_status VARCHAR(30) NULL,
  agent_phone VARCHAR(20) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_support_calls_started ON support_calls(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_calls_driver ON support_calls(driver_id);
CREATE INDEX IF NOT EXISTS idx_support_calls_user ON support_calls(user_id);
CREATE INDEX IF NOT EXISTS idx_support_calls_phone ON support_calls(phone_number);
CREATE INDEX IF NOT EXISTS idx_support_callbacks_open ON support_callbacks(status, due_at);
CREATE INDEX IF NOT EXISTS idx_support_callbacks_driver ON support_callbacks(driver_id);
CREATE INDEX IF NOT EXISTS idx_support_callbacks_user ON support_callbacks(user_id);
CREATE INDEX IF NOT EXISTS idx_support_calls_in_progress ON support_calls(handled_by) WHERE outcome = 'in_progress';
