import { query } from '../../shared/database';
import { FinanceConfigService } from './finance-config.service';
import { BLOCKING_PENALTY_STATUSES, toPaise } from './finance.model';

/**
 * Booking and ride-acceptance checks for the MAIN-wallet side of finance:
 * unpaid approved cancellation penalties and the driver main-wallet minimum.
 * The 10x ride wallet keeps its own separate check (RideWalletService.checkDriverEligibility).
 *
 *  - Penalties block only when finance_config.enforcement_mode = ENFORCE.
 *  - The driver minimum applies only when driver_min_balance_enabled = true.
 *  - A penalty in review never blocks.
 */

export interface OutstandingPenalty {
  id: string;
  trip_id: string;
  trip_code: string | null;
  reason: string | null;
  amount_paise: number;
  outstanding_paise: number;
  status: string;
  created_at: string;
}

export async function outstandingPenalties(
  partyType: 'CUSTOMER' | 'DRIVER',
  partyId: string
): Promise<OutstandingPenalty[]> {
  const res = await query(
    `SELECT p.id, p.trip_id, t.trip_code, p.reason, p.amount_paise, p.outstanding_paise, p.status, p.created_at
       FROM penalties p
       LEFT JOIN trips t ON t.trip_id = p.trip_id
      WHERE p.party_type = $1 AND p.party_id = $2
        AND p.status = ANY($3) AND p.outstanding_paise > 0
      ORDER BY p.created_at`,
    [partyType, partyId, BLOCKING_PENALTY_STATUSES]
  );
  return res.rows.map((r: any) => ({
    ...r,
    amount_paise: Number(r.amount_paise),
    outstanding_paise: Number(r.outstanding_paise),
  }));
}

const sum = (rows: OutstandingPenalty[]) => rows.reduce((t, r) => t + r.outstanding_paise, 0);

export const EligibilityService = {
  /** A first-time customer with a ₹0 wallet can always book: there is no deposit rule. */
  async customerBooking(userId: string) {
    const config = await FinanceConfigService.getConfig();
    const penalties =
      config.enforcement_mode === 'ENFORCE' ? await outstandingPenalties('CUSTOMER', userId) : [];
    const outstanding = sum(penalties);
    // Penalties are paid from the wallet only: top up the shortfall first, then "Pay from wallet".
    let balance = 0;
    if (outstanding > 0) {
      const w = await query(`SELECT balance FROM user_wallets WHERE user_id = $1`, [userId]);
      balance = toPaise(w.rows[0]?.balance);
    }
    return {
      eligible: outstanding === 0,
      code: outstanding > 0 ? ('OUTSTANDING_PENALTY' as const) : null,
      outstanding_penalty_paise: outstanding,
      wallet_balance_paise: balance,
      payable_from_wallet_paise: Math.min(balance, outstanding),
      required_topup_paise: Math.max(0, outstanding - balance),
      penalties,
    };
  },

  /**
   * Penalties are paid from the main wallet only. required_topup = what to add so that,
   * after paying the penalty from the wallet, the balance is still at the minimum:
   * max(0, outstanding + minimum - balance).
   */
  async driverRides(driverId: string) {
    const config = await FinanceConfigService.getConfig();
    const penalties =
      config.enforcement_mode === 'ENFORCE' ? await outstandingPenalties('DRIVER', driverId) : [];
    const outstanding = sum(penalties);

    const w = await query(`SELECT balance FROM driver_wallets WHERE driver_id = $1`, [driverId]);
    const balance = toPaise(w.rows[0]?.balance);
    const minimum = config.driver_min_balance_enabled ? config.driver_min_wallet_balance_paise : 0;
    const requiredTopup = Math.max(0, outstanding + minimum - balance);

    const reasons: string[] = [];
    if (outstanding > 0) reasons.push('OUTSTANDING_PENALTY');
    if (balance < minimum) reasons.push('BELOW_MINIMUM_BALANCE');

    return {
      eligible: reasons.length === 0,
      code: reasons.length ? ('PAYMENT_REQUIRED' as const) : null,
      reasons,
      main_wallet_balance_paise: balance,
      minimum_balance_paise: minimum,
      outstanding_penalty_paise: outstanding,
      payable_from_wallet_paise: Math.min(balance, outstanding),
      required_topup_paise: requiredTopup,
      penalties,
    };
  },

  /** Error thrown at accept / go-online when the main-wallet side blocks the driver. */
  async assertDriverCanTakeRides(driverId: string) {
    const e = await this.driverRides(driverId);
    if (e.eligible) return;
    const rs = (paise: number) => `₹${(paise / 100).toFixed(2)}`;
    const parts: string[] = [];
    if (e.required_topup_paise > 0)
      parts.push(`add ${rs(e.required_topup_paise)} to your main wallet`);
    if (e.outstanding_penalty_paise > 0)
      parts.push(`pay your pending penalty of ${rs(e.outstanding_penalty_paise)} from the wallet`);
    if (e.minimum_balance_paise > 0 && e.required_topup_paise > 0)
      parts.push(`keep the ${rs(e.minimum_balance_paise)} minimum balance`);
    throw {
      statusCode: 400,
      code: 'PAYMENT_REQUIRED',
      message: `Payment required: ${parts.join(' and ')} to accept rides.`,
      details: e,
    };
  },

  async assertCustomerCanBook(userId: string) {
    const e = await this.customerBooking(userId);
    if (e.eligible) return;
    throw {
      statusCode: 400,
      code: 'OUTSTANDING_PENALTY',
      message:
        e.required_topup_paise > 0
          ? `Your previous ride has an unpaid cancellation penalty of ₹${(e.outstanding_penalty_paise / 100).toFixed(2)}. Add ₹${(e.required_topup_paise / 100).toFixed(2)} to your wallet, then pay it from the wallet to book your next ride.`
          : `Your previous ride has an unpaid cancellation penalty of ₹${(e.outstanding_penalty_paise / 100).toFixed(2)}. Pay it from your wallet to book your next ride.`,
      details: e,
    };
  },

  /**
   * Parameters for the dispatch SQL filter (see dispatchFilterSql), so drivers who cannot
   * accept are never offered rides.
   */
  async dispatchGate(): Promise<{ blockPenalties: boolean; minMainBalancePaise: number }> {
    const config = await FinanceConfigService.getConfig();
    return {
      blockPenalties: config.enforcement_mode === 'ENFORCE',
      minMainBalancePaise: config.driver_min_balance_enabled
        ? config.driver_min_wallet_balance_paise
        : 0,
    };
  },
};

/**
 * SQL to append to a driver dispatch WHERE clause (driver table alias `d`).
 * `p1` / `p2` are the placeholder numbers bound to gate.blockPenalties and
 * gate.minMainBalancePaise. A switched-off check references no new column, so
 * dispatch keeps working even before the finance migration has run.
 */
export const dispatchFilterSql = (
  gate: { blockPenalties: boolean; minMainBalancePaise: number },
  p1: number,
  p2: number
) => {
  const penalty = gate.blockPenalties
    ? `AND ($${p1}::boolean = false OR COALESCE(d.has_unpaid_penalty, false) = false)`
    : `AND $${p1}::boolean = false`;
  const minimum =
    gate.minMainBalancePaise > 0
      ? `AND COALESCE((SELECT ROUND(dw.balance * 100) FROM driver_wallets dw WHERE dw.driver_id = d.id), 0) >= $${p2}::bigint`
      : `AND $${p2}::bigint = 0`;
  return `
        ${penalty}
        ${minimum}`;
};
