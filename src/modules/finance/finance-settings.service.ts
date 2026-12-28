import { query } from '../../shared/database';
import { AdminAuditRepository } from './admin-audit.repository';
import { FinanceConfigService, parseFinanceConfig } from './finance-config.service';
import { CancellationPolicyRules, FinanceConfig } from './finance.model';
import { inTransaction, PenaltyError } from './penalty.service';

type Client = { query: (sql: string, params?: any[]) => Promise<any> };

/**
 * Admin changes to the finance settings (system_config 'finance_config') and to the
 * cancellation policy. Every change is audited with a reason. A policy is never edited:
 * publishing saves a new version and makes it the active one; past cancellations keep
 * pointing at the version they were judged by.
 *
 * Each API instance caches both for up to 30 s, so a change reaches every instance
 * within 30 s (the instance that handled the request at once).
 */
export const FinanceSettingsService = {
  async getConfig() {
    const r = await query(
      `SELECT value, updated_at FROM system_config WHERE key = 'finance_config'`
    );
    return {
      config: parseFinanceConfig(r.rows[0]?.value),
      updated_at: r.rows[0]?.updated_at || null,
    };
  },

  async updateConfig(changes: Partial<FinanceConfig>, adminId: string | null, reason: string) {
    if (!reason?.trim()) throw new PenaltyError(400, 'REASON_REQUIRED', 'A reason is required');
    const result = await inTransaction(async (client: Client) => {
      const r = await client.query(
        `SELECT value FROM system_config WHERE key = 'finance_config' FOR UPDATE`
      );
      const before = parseFinanceConfig(r.rows[0]?.value);
      const after = parseFinanceConfig({ ...before, ...changes });
      if (r.rows[0]) {
        await client.query(
          `UPDATE system_config SET value = $1::jsonb, updated_at = NOW() WHERE key = 'finance_config'`,
          [JSON.stringify(after)]
        );
      } else {
        await client.query(
          `INSERT INTO system_config (key, value, description) VALUES ('finance_config', $1::jsonb, 'Cancellation, penalty and wallet rules')`,
          [JSON.stringify(after)]
        );
      }
      await AdminAuditRepository.record(
        {
          adminId,
          action: 'FINANCE_CONFIG_UPDATED',
          entityType: 'config',
          entityId: null,
          before,
          after,
          reason: reason.trim(),
        },
        client
      );
      return after;
    });
    FinanceConfigService.clearCache();
    return result;
  },

  async listPolicies() {
    const r = await query(
      `SELECT id, version, rules, is_active, effective_from, change_note, created_by, created_at
         FROM cancellation_policies ORDER BY version DESC LIMIT 50`
    );
    return r.rows;
  },

  async publishPolicy(rules: CancellationPolicyRules, adminId: string | null, changeNote: string) {
    if (!changeNote?.trim())
      throw new PenaltyError(400, 'REASON_REQUIRED', 'Describe what changed');
    const result = await inTransaction(async (client: Client) => {
      // Lock the table's active row (and serialise publishers) before picking the next version.
      await client.query(`LOCK TABLE cancellation_policies IN SHARE ROW EXCLUSIVE MODE`);
      const prev =
        (await client.query(`SELECT * FROM cancellation_policies WHERE is_active`)).rows[0] || null;
      const next = (
        await client.query(`SELECT COALESCE(MAX(version), 0) + 1 AS v FROM cancellation_policies`)
      ).rows[0].v;
      await client.query(`UPDATE cancellation_policies SET is_active = FALSE WHERE is_active`);
      const ins = await client.query(
        `INSERT INTO cancellation_policies (version, rules, is_active, change_note, created_by)
         VALUES ($1, $2::jsonb, TRUE, $3, $4) RETURNING *`,
        [next, JSON.stringify(rules), changeNote.trim(), adminId]
      );
      await AdminAuditRepository.record(
        {
          adminId,
          action: 'POLICY_PUBLISHED',
          entityType: 'policy',
          entityId: ins.rows[0].id,
          before: prev ? { version: prev.version, rules: prev.rules } : null,
          after: { version: next, rules },
          reason: changeNote.trim(),
        },
        client
      );
      return ins.rows[0];
    });
    FinanceConfigService.clearCache();
    return result;
  },
};
