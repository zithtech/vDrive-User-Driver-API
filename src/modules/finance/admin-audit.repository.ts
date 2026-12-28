import { query } from '../../shared/database';

export interface AdminAuditEntry {
  adminId: string | null;
  /** e.g. PENALTY_APPROVED, PENALTY_WAIVED, REFUND_APPROVED, POLICY_PUBLISHED, CONFIG_UPDATED */
  action: string;
  /** penalty | refund | wallet | policy | config */
  entityType: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  /** Required for waivers, reversals and manual adjustments. */
  reason?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export const AdminAuditRepository = {
  /**
   * Appends to admin_audit_logs. Pass the transaction's client so the audit row
   * commits or rolls back together with the money movement it describes.
   */
  async record(entry: AdminAuditEntry, client?: { query: typeof query }): Promise<void> {
    const run = client ? client.query.bind(client) : query;
    await run(
      `INSERT INTO admin_audit_logs
         (admin_id, action, entity_type, entity_id, before_state, after_state, reason, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        entry.adminId || null,
        entry.action,
        entry.entityType,
        entry.entityId || null,
        entry.before === undefined ? null : JSON.stringify(entry.before),
        entry.after === undefined ? null : JSON.stringify(entry.after),
        entry.reason || null,
        entry.ip || null,
        entry.userAgent || null,
      ]
    );
  },
};
