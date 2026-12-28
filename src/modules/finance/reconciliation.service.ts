import { query } from '../../shared/database';
import { logger } from '../../shared/logger';
import { BLOCKING_PENALTY_STATUSES } from './finance.model';

/**
 * Nightly finance reconciliation (read-only: it reports, it never fixes).
 *
 * Checks:
 *  1. wallet_vs_ledger   – each customer / driver main wallet balance equals the sum of its ledger rows
 *                          (credits are stored positive, debits negative).
 *  2. ledger_row_math    – every ledger row with balance_before/after has after − before = amount.
 *  3. penalty_outstanding – outstanding = amount − (wallet payments + waivers) for charged penalties,
 *                          and 0 for reversed ones; never negative.
 *  4. blocked_flag       – users/drivers.has_unpaid_penalty matches the penalties table.
 *  5. refund_credit      – every CREDITED refund has exactly one REFUND_CREDIT ledger row (key refund:<id>).
 *
 * Wallets that already disagreed with their ledger before the finance build show up in check 1;
 * the first run gives the baseline to explain or correct with an admin adjustment.
 */

export interface ReconciliationIssue {
  check: string;
  party_type?: 'CUSTOMER' | 'DRIVER';
  party_id?: string;
  entity_id?: string;
  expected: string | number | boolean | null;
  actual: string | number | boolean | null;
  detail?: string;
}

export interface ReconciliationReport {
  ran_at: string;
  ok: boolean;
  counts: Record<string, number>;
  issues: ReconciliationIssue[];
  truncated: boolean;
}

const LIMIT = 200; // issues per check, so one bad pattern cannot flood the report

const WALLETS = [
  {
    party: 'CUSTOMER' as const,
    wallets: 'user_wallets',
    ledger: 'user_wallet_transactions',
    owner: 'user_id',
  },
  {
    party: 'DRIVER' as const,
    wallets: 'driver_wallets',
    ledger: 'driver_wallet_transactions',
    owner: 'driver_id',
  },
];

export const ReconciliationService = {
  async run(): Promise<ReconciliationReport> {
    const issues: ReconciliationIssue[] = [];
    const counts: Record<string, number> = {};
    let truncated = false;
    const add = (check: string, rows: ReconciliationIssue[]) => {
      counts[check] = (counts[check] || 0) + rows.length;
      if (rows.length >= LIMIT) truncated = true;
      issues.push(...rows);
    };

    // 1 + 2: wallets against their ledgers (amounts compared in paise to avoid float noise)
    for (const w of WALLETS) {
      const bal = await query(
        `SELECT w.${w.owner} AS party_id,
                ROUND(w.balance * 100)::bigint AS balance_paise,
                ROUND(COALESCE(SUM(t.amount), 0) * 100)::bigint AS ledger_paise
           FROM ${w.wallets} w
           LEFT JOIN ${w.ledger} t ON t.${w.owner} = w.${w.owner}
          GROUP BY w.${w.owner}, w.balance
         HAVING ROUND(w.balance * 100) <> ROUND(COALESCE(SUM(t.amount), 0) * 100)
          LIMIT ${LIMIT}`
      );
      add(
        'wallet_vs_ledger',
        bal.rows.map((r: any) => ({
          check: 'wallet_vs_ledger',
          party_type: w.party,
          party_id: r.party_id,
          expected: Number(r.ledger_paise),
          actual: Number(r.balance_paise),
          detail: 'wallet balance (paise) vs sum of ledger rows',
        }))
      );

      const rows = await query(
        `SELECT id, ${w.owner} AS party_id, amount, balance_before, balance_after
           FROM ${w.ledger}
          WHERE balance_before IS NOT NULL AND balance_after IS NOT NULL
            AND ROUND((balance_after - balance_before) * 100) <> ROUND(amount * 100)
          LIMIT ${LIMIT}`
      );
      add(
        'ledger_row_math',
        rows.rows.map((r: any) => ({
          check: 'ledger_row_math',
          party_type: w.party,
          party_id: r.party_id,
          entity_id: r.id,
          expected: Number(r.amount),
          actual: Number(r.balance_after) - Number(r.balance_before),
          detail: 'balance_after − balance_before vs amount (rupees)',
        }))
      );
    }

    // 3: penalty outstanding against its settlements
    const pen = await query(
      `SELECT p.id, p.party_type, p.party_id, p.status, p.amount_paise, p.outstanding_paise,
              COALESCE(SUM(s.amount_paise) FILTER (WHERE s.source IN ('WALLET', 'WAIVER')), 0)::bigint AS settled
         FROM penalties p
         LEFT JOIN penalty_settlements s ON s.penalty_id = p.id
        GROUP BY p.id
       HAVING p.outstanding_paise < 0
           OR (p.status = 'REVERSED' AND p.outstanding_paise <> 0)
           OR (p.status = 'PAID' AND p.outstanding_paise <> 0)
           OR (p.status IN ('APPROVED', 'PARTIALLY_PAID', 'PAID', 'WAIVED')
               AND p.outstanding_paise <> p.amount_paise
                   - COALESCE(SUM(s.amount_paise) FILTER (WHERE s.source IN ('WALLET', 'WAIVER')), 0))
        LIMIT ${LIMIT}`
    );
    add(
      'penalty_outstanding',
      pen.rows.map((r: any) => ({
        check: 'penalty_outstanding',
        party_type: r.party_type,
        party_id: r.party_id,
        entity_id: r.id,
        expected:
          r.status === 'REVERSED' ? 0 : Number(r.amount_paise) - Number(r.settled),
        actual: Number(r.outstanding_paise),
        detail: `status ${r.status}`,
      }))
    );

    // 4: blocked flag
    for (const [party, table] of [
      ['CUSTOMER', 'users'],
      ['DRIVER', 'drivers'],
    ] as const) {
      const flag = await query(
        `SELECT x.id, COALESCE(x.has_unpaid_penalty, false) AS flag, b.blocked
           FROM ${table} x
           JOIN LATERAL (
             SELECT EXISTS (
               SELECT 1 FROM penalties p
                WHERE p.party_type = $1 AND p.party_id = x.id
                  AND p.status = ANY($2) AND p.outstanding_paise > 0
             ) AS blocked
           ) b ON true
          WHERE COALESCE(x.has_unpaid_penalty, false) <> b.blocked
          LIMIT ${LIMIT}`,
        [party, BLOCKING_PENALTY_STATUSES]
      );
      add(
        'blocked_flag',
        flag.rows.map((r: any) => ({
          check: 'blocked_flag',
          party_type: party,
          party_id: r.id,
          expected: r.blocked,
          actual: r.flag,
          detail: `${table}.has_unpaid_penalty`,
        }))
      );
    }

    // 5: credited refunds have their one ledger row
    for (const w of WALLETS) {
      const ref = await query(
        `SELECT r.id, r.party_id, r.refund_paise, COUNT(t.id)::int AS rows,
                ROUND(COALESCE(SUM(t.amount), 0) * 100)::bigint AS credited
           FROM refunds r
           LEFT JOIN ${w.ledger} t ON t.idempotency_key = 'refund:' || r.id::text
          WHERE r.party_type = $1 AND r.status = 'CREDITED'
          GROUP BY r.id
         HAVING COUNT(t.id) <> 1 OR ROUND(COALESCE(SUM(t.amount), 0) * 100) <> r.refund_paise
          LIMIT ${LIMIT}`,
        [w.party]
      );
      add(
        'refund_credit',
        ref.rows.map((r: any) => ({
          check: 'refund_credit',
          party_type: w.party,
          party_id: r.party_id,
          entity_id: r.id,
          expected: Number(r.refund_paise),
          actual: Number(r.credited),
          detail: `${r.rows} REFUND_CREDIT ledger row(s)`,
        }))
      );
    }

    for (const c of [
      'wallet_vs_ledger',
      'ledger_row_math',
      'penalty_outstanding',
      'blocked_flag',
      'refund_credit',
    ])
      counts[c] = counts[c] || 0;

    return {
      ran_at: new Date().toISOString(),
      ok: issues.length === 0,
      counts,
      issues,
      truncated,
    };
  },

  /** Cron entry: logs a summary and every issue; alerting hooks onto the error log. */
  async runAndLog(): Promise<ReconciliationReport> {
    const report = await this.run();
    if (report.ok) {
      logger.info('[finance-reconciliation] OK: all wallets, penalties and refunds agree');
    } else {
      logger.error(
        `[finance-reconciliation] ${report.issues.length} issue(s)${report.truncated ? ' (truncated)' : ''}: ${JSON.stringify(report.counts)}`
      );
      for (const i of report.issues) logger.error(`[finance-reconciliation] ${JSON.stringify(i)}`);
    }
    return report;
  },
};
