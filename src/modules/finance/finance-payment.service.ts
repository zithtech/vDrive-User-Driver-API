import { DriverRepository } from '../drivers/driver.repository';
import { UserRepository } from '../users/user.repository';
import { outstandingPenalties } from './eligibility.service';
import { PartyType, paiseToRupees, toPaise, WALLET_TXN } from './finance.model';
import { inTransaction, PenaltyError, PenaltyService } from './penalty.service';

/**
 * Paying cancellation penalties (Phase 4).
 *
 * Penalties are paid from the wallet ONLY (customer wallet / driver main wallet).
 * If the wallet is short, the person first tops up the wallet with the normal top-up
 * (Razorpay -> wallet), then taps "Pay from wallet". There is no direct gateway payment
 * of a penalty, so every rupee is visible in the wallet ledger.
 * The customer wallet is never deducted automatically: only on their tap.
 */

type Caller = { id: string; partyType: PartyType };
type Client = { query: (sql: string, params?: any[]) => Promise<any> };

const rupees = (paise: number) => Number(paiseToRupees(paise));

export const FinancePaymentService = {
  /**
   * Pays what the wallet covers, oldest penalty first; the rest stays owed.
   * idempotencyKey makes a double tap or a retry safe.
   */
  async payFromWallet(caller: Caller, opts: { idempotencyKey: string; penaltyIds?: string[] }) {
    if (!opts.idempotencyKey || opts.idempotencyKey.length < 8 || opts.idempotencyKey.length > 64) {
      throw new PenaltyError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'idempotency_key (8-64 characters) is required'
      );
    }
    const isDriver = caller.partyType === 'DRIVER';
    const walletTable = isDriver ? 'driver_wallets' : 'user_wallets';
    const ownerCol = isDriver ? 'driver_id' : 'user_id';
    const ledgerTable = isDriver ? 'driver_wallet_transactions' : 'user_wallet_transactions';
    const repo = isDriver ? DriverRepository : UserRepository;
    try {
      return await inTransaction(async (client: Client) => {
        const list = await client.query(
          `SELECT * FROM penalties
            WHERE party_type = $1 AND party_id = $2 AND status IN ('APPROVED', 'PARTIALLY_PAID') AND outstanding_paise > 0
              AND ($3::uuid[] IS NULL OR id = ANY($3::uuid[]))
            ORDER BY created_at FOR UPDATE`,
          [caller.partyType, caller.id, opts.penaltyIds?.length ? opts.penaltyIds : null]
        );
        const w = await client.query(
          `SELECT balance FROM ${walletTable} WHERE ${ownerCol} = $1 FOR UPDATE`,
          [caller.id]
        );
        let available = toPaise(w.rows[0]?.balance);
        let paid = 0;

        for (const p of list.rows) {
          const take = Math.min(available, Number(p.outstanding_paise));
          if (take <= 0) break;
          const key = `${opts.idempotencyKey}:${p.id}`;
          await repo.deductFromWallet(
            caller.id,
            rupees(take),
            WALLET_TXN.CUSTOMER_PENALTY_PAYMENT, // same type for both wallets
            'Cancellation penalty paid from wallet',
            client,
            {
              source: 'PENALTY',
              rideId: p.trip_id,
              idempotencyKey: key,
              metadata: { penalty_id: p.id },
            }
          );
          const txn = await client.query(
            `SELECT id FROM ${ledgerTable} WHERE idempotency_key = $1`,
            [key]
          );
          await PenaltyService.applySettlement(client, p, take, {
            idempotencyKey: key,
            walletTxnId: txn.rows[0]?.id,
          });
          available -= take;
          paid += take;
        }

        await PenaltyService.refreshBlockedFlag(client, caller.partyType, caller.id);
        const owed =
          list.rows.reduce((t: number, p: any) => t + Number(p.outstanding_paise), 0) - paid;
        return {
          already_processed: false,
          paid_paise: paid,
          still_owed_paise: owed,
          wallet_balance_paise: available,
        };
      });
    } catch (err: any) {
      // Same idempotency key again (double tap / retry): the first attempt already paid.
      if (err?.code === '23505') {
        const owed = (await outstandingPenalties(caller.partyType, caller.id)).reduce(
          (t, p) => t + p.outstanding_paise,
          0
        );
        return { already_processed: true, still_owed_paise: owed };
      }
      throw err;
    }
  },
};
