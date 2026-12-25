import { DriverRepository } from '../drivers/driver.repository';
import { UserRepository } from '../users/user.repository';
import { AdminAuditRepository } from './admin-audit.repository';
import { FinanceConfigService } from './finance-config.service';
import { PartyType, paiseToRupees, toPaise, WALLET_TXN } from './finance.model';
import { inTransaction, PenaltyError } from './penalty.service';

/**
 * Refunds (Phase 5). Always credited to a wallet: the customer wallet or the driver's
 * main wallet. Nothing is refunded through the payment gateway.
 *
 *   PENDING --approve--> CREDITED (wallet credited in the same transaction)
 *   PENDING --reject---> REJECTED
 *
 * A trip has at most one live refund per person (DB index), and a refund is credited
 * at most once (wallet ledger idempotency key `refund:<id>`).
 */

type Client = { query: (sql: string, params?: any[]) => Promise<any> };

const MAX_REFUND_PAISE = 10_000_000; // ₹1,00,000 per refund
const rupees = (paise: number) => Number(paiseToRupees(paise));
const repoFor = (party: PartyType) => (party === 'DRIVER' ? DriverRepository : UserRepository);

export interface CreateRefundInput {
  partyType: PartyType;
  partyId: string;
  /** What goes into the wallet. */
  refundPaise: number;
  reason: string;
  tripId?: string | null;
  adminId: string | null;
  /** Admin-chosen key so a double submit creates one refund. */
  idempotencyKey: string;
  /** Credit at once instead of leaving it PENDING for a second look. */
  approveNow?: boolean;
}

async function insertRefund(client: Client, row: Record<string, unknown>) {
  const cols = Object.keys(row);
  const res = await client.query(
    `INSERT INTO refunds (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
     ON CONFLICT DO NOTHING RETURNING *`,
    Object.values(row)
  );
  return res.rows[0] || null;
}

async function lockRefund(client: Client, id: string) {
  const r = await client.query(`SELECT * FROM refunds WHERE id = $1 FOR UPDATE`, [id]);
  if (!r.rows[0]) throw new PenaltyError(404, 'REFUND_NOT_FOUND', 'Refund not found');
  return r.rows[0];
}

export const RefundService = {
  /** Credits a PENDING refund (already locked) to the wallet and marks it CREDITED. */
  async credit(client: Client, refund: any, adminId: string | null) {
    const key = `refund:${refund.id}`;
    await repoFor(refund.party_type).addToWallet(
      refund.party_id,
      rupees(Number(refund.refund_paise)),
      WALLET_TXN.CUSTOMER_REFUND_CREDIT, // same type for both wallets
      refund.reason ? `Refund: ${refund.reason}`.slice(0, 250) : 'Refund',
      client,
      refund.id,
      {
        source: 'REFUND',
        rideId: refund.trip_id,
        idempotencyKey: key,
        adminId,
        metadata: { refund_id: refund.id },
      }
    );
    const table =
      refund.party_type === 'DRIVER' ? 'driver_wallet_transactions' : 'user_wallet_transactions';
    const txn = await client.query(`SELECT id FROM ${table} WHERE idempotency_key = $1`, [key]);
    const r = await client.query(
      `UPDATE refunds SET status = 'CREDITED', wallet_txn_id = $2, approved_by = $3, approved_at = NOW(), updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      [refund.id, txn.rows[0]?.id || null, adminId]
    );
    return r.rows[0];
  },

  /** Admin refund to a customer or driver wallet, optionally for a trip. */
  async create(input: CreateRefundInput) {
    const reason = input.reason?.trim();
    if (!reason || reason.length < 5)
      throw new PenaltyError(400, 'REASON_REQUIRED', 'A reason is required');
    if (
      !Number.isInteger(input.refundPaise) ||
      input.refundPaise <= 0 ||
      input.refundPaise > MAX_REFUND_PAISE
    ) {
      throw new PenaltyError(400, 'INVALID_AMOUNT', 'Refund must be between ₹0.01 and ₹1,00,000');
    }
    if (
      !input.idempotencyKey ||
      input.idempotencyKey.length < 8 ||
      input.idempotencyKey.length > 100
    ) {
      throw new PenaltyError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'idempotency_key (8-100 characters) is required'
      );
    }

    return inTransaction(async (client: Client) => {
      const existing = await client.query(`SELECT * FROM refunds WHERE idempotency_key = $1`, [
        `admin:${input.idempotencyKey}`,
      ]);
      if (existing.rows[0]) return { already_processed: true, refund: existing.rows[0] };

      const personTable = input.partyType === 'DRIVER' ? 'drivers' : 'users';
      const person = await client.query(`SELECT id FROM ${personTable} WHERE id = $1`, [
        input.partyId,
      ]);
      if (!person.rows[0])
        throw new PenaltyError(
          404,
          'PARTY_NOT_FOUND',
          `${input.partyType.toLowerCase()} not found`
        );

      let paidPaise = input.refundPaise;
      if (input.tripId) {
        const t = await client.query(
          `SELECT trip_id, user_id, driver_id, payment_status, paid_amount FROM trips WHERE trip_id = $1 FOR UPDATE`,
          [input.tripId]
        );
        const trip = t.rows[0];
        if (!trip) throw new PenaltyError(404, 'TRIP_NOT_FOUND', 'Trip not found');
        const owner = input.partyType === 'DRIVER' ? trip.driver_id : trip.user_id;
        if (owner !== input.partyId) {
          throw new PenaltyError(
            400,
            'TRIP_NOT_THEIRS',
            'This trip does not belong to that person'
          );
        }
        if (input.partyType === 'CUSTOMER') {
          // A customer trip refund can never be more than what was paid for the trip.
          paidPaise = trip.payment_status === 'PAID' ? toPaise(trip.paid_amount) : 0;
          if (paidPaise <= 0)
            throw new PenaltyError(400, 'TRIP_NOT_PAID', 'Nothing was paid for this trip');
          if (input.refundPaise > paidPaise) {
            throw new PenaltyError(
              400,
              'REFUND_MORE_THAN_PAID',
              `Refund cannot exceed the ₹${(paidPaise / 100).toFixed(2)} paid for this trip`
            );
          }
        }
      }

      const refund = await insertRefund(client, {
        party_type: input.partyType,
        party_id: input.partyId,
        trip_id: input.tripId || null,
        paid_paise: paidPaise,
        charge_paise: paidPaise - input.refundPaise,
        refund_paise: input.refundPaise,
        reason,
        idempotency_key: `admin:${input.idempotencyKey}`,
      });
      if (!refund) {
        throw new PenaltyError(
          409,
          'REFUND_EXISTS',
          'This trip already has an open or credited refund for that person'
        );
      }
      const final = input.approveNow ? await this.credit(client, refund, input.adminId) : refund;
      await AdminAuditRepository.record(
        {
          adminId: input.adminId,
          action: input.approveNow ? 'REFUND_CREDITED' : 'REFUND_CREATED',
          entityType: 'refund',
          entityId: refund.id,
          after: final,
          reason,
        },
        client
      );
      return { already_processed: false, refund: final };
    });
  },

  async approve(refundId: string, adminId: string | null, note?: string) {
    return inTransaction(async (client: Client) => {
      const r = await lockRefund(client, refundId);
      if (r.status === 'CREDITED') return r;
      if (r.status !== 'PENDING') {
        throw new PenaltyError(
          409,
          'INVALID_STATE',
          `This refund cannot be approved (now ${r.status})`
        );
      }
      const updated = await this.credit(client, r, adminId);
      await AdminAuditRepository.record(
        {
          adminId,
          action: 'REFUND_CREDITED',
          entityType: 'refund',
          entityId: r.id,
          before: r,
          after: updated,
          reason: note,
        },
        client
      );
      return updated;
    });
  },

  async reject(refundId: string, adminId: string | null, reason: string) {
    if (!reason?.trim()) throw new PenaltyError(400, 'REASON_REQUIRED', 'A reason is required');
    return inTransaction(async (client: Client) => {
      const r = await lockRefund(client, refundId);
      if (r.status !== 'PENDING') {
        throw new PenaltyError(
          409,
          'INVALID_STATE',
          `This refund cannot be rejected (now ${r.status})`
        );
      }
      const u = await client.query(
        `UPDATE refunds SET status = 'REJECTED', failure_reason = $2, approved_by = $3, approved_at = NOW(), updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [r.id, reason.trim(), adminId]
      );
      await AdminAuditRepository.record(
        {
          adminId,
          action: 'REFUND_REJECTED',
          entityType: 'refund',
          entityId: r.id,
          before: r,
          after: u.rows[0],
          reason: reason.trim(),
        },
        client
      );
      return u.rows[0];
    });
  },

  /**
   * Called inside the cancellation transaction (ENFORCE only). If the customer had already
   * paid for the trip, the full amount goes back to their wallet. Any cancellation penalty
   * stays a separate penalty they can pay from that wallet, so nothing is netted twice.
   * admin_review_enabled: leave it PENDING for an admin; otherwise credit at once.
   */
  async createForCancelledTrip(client: Client, rc: any) {
    if (!rc.trip_cancelled || !rc.user_id) return null;
    const config = await FinanceConfigService.getConfig();
    if (config.enforcement_mode !== 'ENFORCE') return null;
    const t = await client.query(
      `SELECT payment_status, paid_amount, user_id FROM trips WHERE trip_id = $1`,
      [rc.trip_id]
    );
    const trip = t.rows[0];
    if (!trip || trip.payment_status !== 'PAID' || trip.user_id !== rc.user_id) return null;
    const paid = toPaise(trip.paid_amount);
    if (paid <= 0) return null;
    const refund = await insertRefund(client, {
      party_type: 'CUSTOMER',
      party_id: rc.user_id,
      trip_id: rc.trip_id,
      cancellation_id: rc.id,
      paid_paise: paid,
      charge_paise: 0,
      refund_paise: paid,
      reason: 'Trip cancelled after payment',
      idempotency_key: `cancel:${rc.id}`,
    });
    if (!refund) return null;
    return config.admin_review_enabled ? refund : this.credit(client, refund, null);
  },
};
