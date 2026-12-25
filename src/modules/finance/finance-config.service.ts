import { query } from '../../shared/database';
import { logger } from '../../shared/logger';
import {
  CancellationPolicy,
  DEFAULT_FINANCE_CONFIG,
  ENFORCEMENT_MODES,
  FinanceConfig,
} from './finance.model';

const CACHE_MS = 30_000;
let configCache: { value: FinanceConfig; at: number } | null = null;
let policyCache: { value: CancellationPolicy | null; at: number } | null = null;

const nonNegInt = (v: unknown, fallback: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
};

/**
 * Merges a stored finance_config over the defaults, dropping invalid values.
 * customer_topup_required is forced false: the first ride never needs a deposit.
 */
export function parseFinanceConfig(raw: unknown): FinanceConfig {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_FINANCE_CONFIG;
  return {
    enforcement_mode: (ENFORCEMENT_MODES as readonly string[]).includes(
      v.enforcement_mode as string
    )
      ? (v.enforcement_mode as FinanceConfig['enforcement_mode'])
      : d.enforcement_mode,
    driver_min_balance_enabled:
      typeof v.driver_min_balance_enabled === 'boolean'
        ? v.driver_min_balance_enabled
        : d.driver_min_balance_enabled,
    driver_min_wallet_balance_paise: nonNegInt(
      v.driver_min_wallet_balance_paise,
      d.driver_min_wallet_balance_paise
    ),
    customer_topup_required: false,
    admin_review_enabled:
      typeof v.admin_review_enabled === 'boolean' ? v.admin_review_enabled : d.admin_review_enabled,
  };
}

export const FinanceConfigService = {
  /** Cached for 30 s. Falls back to defaults (SHADOW mode) if the row or table is missing. */
  async getConfig(): Promise<FinanceConfig> {
    if (configCache && Date.now() - configCache.at < CACHE_MS) return configCache.value;
    try {
      const res = await query(`SELECT value FROM system_config WHERE key = 'finance_config'`);
      const value = parseFinanceConfig(res.rows[0]?.value);
      configCache = { value, at: Date.now() };
      return value;
    } catch (err: any) {
      logger.error(`finance_config load failed, using defaults: ${err?.message || err}`);
      return DEFAULT_FINANCE_CONFIG;
    }
  },

  /** The one active cancellation policy, or null if none (cancellations are then not evaluated). */
  async getActivePolicy(): Promise<CancellationPolicy | null> {
    if (policyCache && Date.now() - policyCache.at < CACHE_MS) return policyCache.value;
    try {
      const res = await query(
        `SELECT id, version, rules, effective_from FROM cancellation_policies WHERE is_active LIMIT 1`
      );
      const value = (res.rows[0] as CancellationPolicy) || null;
      policyCache = { value, at: Date.now() };
      return value;
    } catch (err: any) {
      logger.error(`Active cancellation policy load failed: ${err?.message || err}`);
      return null;
    }
  },

  /** Call after an admin changes the config or publishes a policy. */
  clearCache() {
    configCache = null;
    policyCache = null;
  },
};
