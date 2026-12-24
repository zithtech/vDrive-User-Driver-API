-- ================================================================
-- Support ticket handling: who owns a ticket, "need more info", who resolved it.
-- Applies to both driver tickets (support_tickets) and rider tickets (user_support_tickets).
-- Status values are unchanged (user_support_tickets has a CHECK for open / in_progress / resolved / closed).
-- Safe to run more than once.
-- ================================================================

ALTER TABLE support_tickets
  ADD COLUMN IF NOT EXISTS assigned_to UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS needs_info_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS resolved_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL;

ALTER TABLE user_support_tickets
  ADD COLUMN IF NOT EXISTS assigned_to UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS needs_info_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS resolved_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_support_tickets_assigned ON support_tickets(assigned_to);
CREATE INDEX IF NOT EXISTS idx_user_support_tickets_assigned ON user_support_tickets(assigned_to);

-- Unread counts and "last message" lookups for the admin inbox.
CREATE INDEX IF NOT EXISTS idx_support_messages_ticket_created ON support_messages(ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_support_messages_ticket_created ON user_support_messages(ticket_id, created_at DESC);

-- is_read was never set before, so every old message would show as unread.
-- Treat messages on finished tickets, and anything an admin has already answered, as read.
UPDATE support_messages m SET is_read = true
WHERE m.is_read = false AND m.sender_type NOT IN ('admin', 'system')
  AND (
    m.ticket_id IN (SELECT id FROM support_tickets WHERE status IN ('resolved', 'closed'))
    OR m.created_at <= (SELECT MAX(a.created_at) FROM support_messages a WHERE a.ticket_id = m.ticket_id AND a.sender_type = 'admin')
  );

UPDATE user_support_messages m SET is_read = true
WHERE m.is_read = false AND m.sender_type = 'user'
  AND (
    m.ticket_id IN (SELECT id FROM user_support_tickets WHERE status IN ('resolved', 'closed'))
    OR m.created_at <= (SELECT MAX(a.created_at) FROM user_support_messages a WHERE a.ticket_id = m.ticket_id AND a.sender_type = 'admin')
  );
