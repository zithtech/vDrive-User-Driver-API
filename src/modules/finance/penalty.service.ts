import { getClient } from '../../shared/database';
import { logger } from '../../shared/logger';
import { DriverRepository } from '../drivers/driver.repository';
import { UserRepository } from '../users/user.repository';
import { AdminAuditRepository } from './admin-audit.repository';
import {
  BLOCKING_PENALTY_STATUSES,
  PartyType,
  paiseToRupees,
  toPaise,
  WALLET_TXN,
} from './finance.model';

type Client = { query: (sql: string, params?: any[]) => Promise<any> };

export class PenaltyError extends Error {
  statusCode: number;
  code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const rupees = (paise: number) => Number(paiseToRupees(paise));

/** Runs fn in one transaction. */
export async function inTransaction<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function lockPenalty(client: Client, penaltyId: string) {
  const res = await client.query(`SELECT * FROM penalties WHERE id = $1 FOR UPDATE`, [penaltyId]);
  if (!res.rows[0]) throw new PenaltyError(404, 'PENALTY_NOT_FOUND', 'Penalty not found');
  return res.rows[0];
}

async function setPenalty(client: Client, id: string, fields: Record<string, unknown>) {
  const keys = Object.keys(fields);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  const res = await client.query(
    `UPDATE penalties SET ${sets}, updated_at = NOW() WHERE id = $1 RETURNING *`,
    [id, ...keys.map((k) => fields[k])]
  );
  return res.rows[0];
}

export const PenaltyService = {
  /**
   * Applies a wallet payment to a penalty already locked by the caller (FOR UPDATE).
   * Pays at most what is owed and returns the amount applied (0 if nothing was owed).
   */
  async applySettlement(
    client: Client,
    penalty: any,
    amountPaise: number,
    refs: { idempotencyKey: string; walletTxnId?: string | null; note?: string }
  ): Promise<number> {
    if (!BLOCKING_PENALTY_STATUSES.includes(penalty.status)) return 0;
    const owed = Number(penalty.outstanding_paise);
    const take = Math.min(owed, Math.max(0, Math.floor(amountPaise)));
    if (take <= 0) return 0;
    await client.query(
      `INSERT INTO penalty_settlements (penalty_id, source, amount_paise, wallet_txn_id, note, idempotency_key)
       VALUES ($1, 'WALLET', $2, $3, $4, $5)`,
      [penalty.id, take, refs.walletTxnId || null, refs.note || null, refs.idempotencyKey]
    );
    const left = owed - take;
    await setPenalty(client, penalty.id, {
      outstanding_paise: left,
      status: left === 0 ? 'PAID' : 'PARTIALLY_PAID',
    });
    return take;
  },

  /**
   * Keeps users/drivers.has_unpaid_penalty in step with the penalties table.
   * Call inside the same transaction as any penalty change.
   */
  async refreshBlockedFlag(client: Client, partyType: PartyType, partyId: string) {
    const table = partyType === 'CUSTOMER' ? 'users' : 'drivers';
    await client.query(
      `UPDATE ${table} SET has_unpaid_penalty = EXISTS (
         SELECT 1 FROM penalties
          WHERE party_type = $2 AND party_id = $1
            AND status = ANY($3) AND outstanding_paise > 0
       ) WHERE id = $1`,
      [partyId, partyType, BLOCKING_PENALTY_STATUSES]
    );
  },

  /**
   * Creates the penalty for an ENFORCE-mode cancellation, inside the caller's transaction.
   * AUTO_APPROVED is approved at once; NEEDS_REVIEW waits for an admin (and never blocks).
   * A review case with no amount (mid-trip) gets no penalty until an admin sets one.
   */
  async createForCancellation(client: Client, rc: any): Promise<any | null> {
    if (rc.enforcement_mode !== 'ENFORCE' || rc.decision === 'NO_FEE' || rc.fee_party === 'NONE')
      return null;
    const amount = Number(rc.computed_fee_paise);
    if (!(amount > 0)) return null;

    const partyType: PartyType = rc.fee_party;
    const partyId = partyType === 'CUSTOMER' ? rc.user_id : rc.driver_id;
    if (!partyId) {
      logger.warn(`Cancellation ${rc.id}: no ${partyType.toLowerCase()} id, penalty not created`);
      return null;
    }

    const evaluation =
      typeof rc.evaluation === 'string' ? JSON.parse(rc.evaluation) : rc.evaluation || {};
    const compPaise =
      partyType === 'CUSTOMER' && rc.driver_id
        ? Number(evaluation.driver_compensation_paise) || 0
        : 0;

    const ins = await client.query(
      `INSERT INTO penalties
         (cancellation_id, trip_id, party_type, party_id, amount_paise, outstanding_paise, status, reason,
          policy_version, compensation_driver_id, compensation_paise, compensation_status)
       VALUES ($1, $2, $3, $4, $5, $5, 'PENDING_REVIEW', $6, $7, $8, $9, $10)
       ON CONFLICT (cancellation_id, party_type) DO NOTHING
       RETURNING *`,
      [
        rc.id,
        rc.trip_id,
        partyType,
        partyId,
        amount,
        `Cancellation ${rc.stage.toLowerCase().replace(/_/g, ' ')}${rc.cancel_reason ? ` (${rc.cancel_reason})` : ''}`,
        rc.policy_version,
        compPaise > 0 ? rc.driver_id : null,
        compPaise,
        compPaise > 0 ? 'PENDING' : 'NONE',
      ]
    );
    const penalty = ins.rows[0];
    if (!penalty) return null; // already created

    if (rc.decision === 'AUTO_APPROVED') return this.applyApproval(client, penalty, null);
    return penalty;
  },

  /**
   * Approval effects, in the caller's transaction (penalty row already locked or just created):
   *  - driver: take what the main wallet holds (never below 0), the rest stays owed;
   *  - customer: the full amount is owed (never taken from the wallet automatically);
   *  - customer penalty with driver compensation: credit the driver's main wallet now.
   */
  async applyApproval(client: Client, penalty: any, adminId: string | null) {
    let outstanding = Number(penalty.amount_paise);

    if (penalty.party_type === 'DRIVER') {
      await client.query(
        `INSERT INTO driver_wallets (driver_id, balance, created_at, updated_at)
         VALUES ($1, 0, NOW(), NOW()) ON CONFLICT (driver_id) DO NOTHING`,
        [penalty.party_id]
      );
      const w = await client.query(
        `SELECT balance FROM driver_wallets WHERE driver_id = $1 FOR UPDATE`,
        [penalty.party_id]
      );
      const take = Math.min(toPaise(w.rows[0]?.balance), outstanding);
      if (take > 0) {
        const key = `penalty:${penalty.id}:wallet`;
        await DriverRepository.deductFromWallet(
          penalty.party_id,
          rupees(take),
          WALLET_TXN.DRIVER_PENALTY_DEDUCTION,
          `Cancellation penalty${take < outstanding ? ' (part)' : ''}`,
          client,
          {
            source: 'PENALTY',
            rideId: penalty.trip_id,
            idempotencyKey: key,
            adminId,
            metadata: { penalty_id: penalty.id },
          }
        );
        const txn = await client.query(
          `SELECT id FROM driver_wallet_transactions WHERE idempotency_key = $1`,
          [key]
        );
        await client.query(
          `INSERT INTO penalty_settlements (penalty_id, source, amount_paise, wallet_txn_id, admin_id, idempotency_key)
           VALUES ($1, 'WALLET', $2, $3, $4, $5)`,
          [penalty.id, take, txn.rows[0]?.id || null, adminId, key]
        );
        outstanding -= take;
      }
    }

    const status =
      outstanding === 0
        ? 'PAID'
        : outstanding < Number(penalty.amount_paise)
          ? 'PARTIALLY_PAID'
          : 'APPROVED';
    let updated = await setPenalty(client, penalty.id, { status, outstanding_paise: outstanding });

    if (updated.compensation_status === 'PENDING' && Number(updated.compensation_paise) > 0) {
      updated = await this.creditCompensation(client, updated, adminId);
    }

    await this.refreshBlockedFlag(client, updated.party_type, updated.party_id);
    return updated;
  },

  /** The customer's fee share (e.g. the full ₹70) to the driver's main wallet. Kept even if later waived. */
  async creditCompensation(client: Client, penalty: any, adminId: string | null) {
    const key = `penalty:${penalty.id}:compensation`;
    await DriverRepository.addToWallet(
      penalty.compensation_driver_id,
      rupees(Number(penalty.compensation_paise)),
      WALLET_TXN.DRIVER_CANCELLATION_COMPENSATION,
      'Customer cancelled after you arrived',
      client,
      key,
      {
        source: 'CANCELLATION_COMPENSATION',
        rideId: penalty.trip_id,
        idempotencyKey: key,
        adminId,
        metadata: { penalty_id: penalty.id },
      }
    );
    return setPenalty(client, penalty.id, {
      compensation_status: 'CREDITED',
      compensation_reference: key,
    });
  },

  async approve(penaltyId: string, adminId: string | null, note?: string) {
    return inTransaction(async (client) => {
      const p = await lockPenalty(client, penaltyId);
      if (p.status !== 'PENDING_REVIEW') {
        throw new PenaltyError(
          409,
          'INVALID_STATE',
          `Only penalties pending review can be approved (now ${p.status})`
        );
      }
      await setPenalty(client, p.id, {
        reviewed_by: adminId,
        reviewed_at: new Date(),
        review_note: note || null,
      });
      const updated = await this.applyApproval(client, { ...p }, adminId);
      await AdminAuditRepository.record(
        {
          adminId,
          action: 'PENALTY_APPROVED',
          entityType: 'penalty',
          entityId: p.id,
          before: p,
          after: updated,
          reason: note,
        },
        client
      );
      return updated;
    });
  },

  async reject(penaltyId: string, adminId: string | null, reason: string) {
    if (!reason?.trim()) throw new PenaltyError(400, 'REASON_REQUIRED', 'A reason is required');
    return inTransaction(async (client) => {
      const p = await lockPenalty(client, penaltyId);
      if (p.status !== 'PENDING_REVIEW') {
        throw new PenaltyError(
          409,
          'INVALID_STATE',
          `Only penalties pending review can be rejected (now ${p.status})`
        );
      }
      const updated = await setPenalty(client, p.id, {
        status: 'REJECTED',
        outstanding_paise: 0,
        reviewed_by: adminId,
        reviewed_at: new Date(),
        review_note: reason.trim(),
        compensation_status:
          p.compensation_status === 'PENDING' ? 'CANCELLED' : p.compensation_status,
      });
      await this.refreshBlockedFlag(client, p.party_type, p.party_id);
      await AdminAuditRepository.record(
        {
          adminId,
          action: 'PENALTY_REJECTED',
          entityType: 'penalty',
          entityId: p.id,
          before: p,
          after: updated,
          reason,
        },
        client
      );
      return updated;
    });
  },

  /** Clears what is still owed. Money already taken stays taken (use reverse for that). */
  async waive(penaltyId: string, adminId: string | null, reason: string) {
    if (!reason?.trim()) throw new PenaltyError(400, 'REASON_REQUIRED', 'A reason is required');
    return inTransaction(async (client) => {
      const p = await lockPenalty(client, penaltyId);
      if (!['PENDING_REVIEW', 'APPROVED', 'PARTIALLY_PAID'].includes(p.status)) {
        throw new PenaltyError(
          409,
          'INVALID_STATE',
          `This penalty cannot be waived (now ${p.status})`
        );
      }
      const owed = Number(p.outstanding_paise);
      if (owed > 0) {
        await client.query(
          `INSERT INTO penalty_settlements (penalty_id, source, amount_paise, admin_id, note, idempotency_key)
           VALUES ($1, 'WAIVER', $2, $3, $4, $5)`,
          [p.id, owed, adminId, reason.trim(), `penalty:${p.id}:waiver`]
        );
      }
      const updated = await setPenalty(client, p.id, {
        status: 'WAIVED',
        outstanding_paise: 0,
        reviewed_by: adminId,
        reviewed_at: new Date(),
        review_note: reason.trim(),
        // A credited driver share is kept; a share never credited (still in review) is dropped.
        compensation_status:
          p.compensation_status === 'PENDING' ? 'CANCELLED' : p.compensation_status,
      });
      await this.refreshBlockedFlag(client, p.party_type, p.party_id);
      await AdminAuditRepository.record(
        {
          adminId,
          action: 'PENALTY_WAIVED',
          entityType: 'penalty',
          entityId: p.id,
          before: p,
          after: updated,
          reason,
        },
        client
      );
      return updated;
    });
  },

  /**
   * Undoes an incorrect penalty: money taken from the driver's main wallet is credited back
   * and nothing stays owed. Gateway payments are refunded through Refunds (Phase 5), so a
   * penalty with a gateway payment is refused here. The driver keeps any compensation.
   */
  async reverse(penaltyId: string, adminId: string | null, reason: string) {
    if (!reason?.trim()) throw new PenaltyError(400, 'REASON_REQUIRED', 'A reason is required');
    return inTransaction(async (client) => {
      const p = await lockPenalty(client, penaltyId);
      if (!['APPROVED', 'PARTIALLY_PAID', 'PAID'].includes(p.status)) {
        throw new PenaltyError(
          409,
          'INVALID_STATE',
          `This penalty cannot be reversed (now ${p.status})`
        );
      }
      const s = await client.query(
        `SELECT source, COALESCE(SUM(amount_paise), 0)::bigint AS total FROM penalty_settlements
          WHERE penalty_id = $1 GROUP BY source`,
        [p.id]
      );
      const bySource = Object.fromEntries(s.rows.map((r: any) => [r.source, Number(r.total)]));
      const walletTaken = (bySource.WALLET || 0) + (bySource.REVERSAL || 0);
      if (walletTaken > 0) {
        const key = `penalty:${p.id}:reversal`;
        const ledger = {
          source: 'PENALTY_REVERSAL',
          rideId: p.trip_id,
          idempotencyKey: key,
          adminId,
          metadata: { penalty_id: p.id },
        };
        const repo = p.party_type === 'DRIVER' ? DriverRepository : UserRepository;
        await repo.addToWallet(
          p.party_id,
          rupees(walletTaken),
          WALLET_TXN.DRIVER_PENALTY_REVERSAL,
          'Cancellation penalty reversed',
          client,
          key,
          ledger
        );
        await client.query(
          `INSERT INTO penalty_settlements (penalty_id, source, amount_paise, admin_id, note, idempotency_key)
           VALUES ($1, 'REVERSAL', $2, $3, $4, $5)`,
          [p.id, -walletTaken, adminId, reason.trim(), key]
        );
      }
      const updated = await setPenalty(client, p.id, {
        status: 'REVERSED',
        outstanding_paise: 0,
        reviewed_by: adminId,
        reviewed_at: new Date(),
        review_note: reason.trim(),
      });
      await this.refreshBlockedFlag(client, p.party_type, p.party_id);
      await AdminAuditRepository.record(
        {
          adminId,
          action: 'PENALTY_REVERSED',
          entityType: 'penalty',
          entityId: p.id,
          before: p,
          after: updated,
          reason,
        },
        client
      );
      return updated;
    });
  },
};
