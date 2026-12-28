// src/modules/main-wallet-admin/mainWalletAdmin.service.ts
import crypto from 'crypto';
import { getClient } from '../../shared/database';
import { logger } from '../../shared/logger';
import { emitToRoom } from '../../sockets/socket';
import { DriverNotifications } from '../notifications';

/**
 * Admin credit / debit of a driver's MAIN (cash) wallet (driver_wallets).
 * This is the only code path that moves money for an admin adjustment; the admin panel
 * calls it through the internal service API. The 10x Ride wallet is a different wallet.
 *
 * Safety:
 *  - one transaction, serialised per driver (advisory lock + row lock)
 *  - idempotency key: a retried click returns the first result and never moves money twice
 *  - per-adjustment and per-driver daily caps (env-configurable)
 *  - a debit can never take the balance below zero
 *  - every adjustment is kept in main_wallet_adjustments (who, why, balance before/after)
 */

export const MAIN_WALLET_REASONS = {
  COMPENSATION: 'Compensation',
  REFUND: 'Refund',
  PAYMENT_ISSUE: 'Payment issue (paid but not credited)',
  PROMOTION: 'Bonus / promotion',
  CORRECTION: 'Correction of a wrong entry',
  OTHER: 'Other',
} as const;
export type MainWalletReason = keyof typeof MAIN_WALLET_REASONS;

export const mainWalletLimits = () => ({
  maxPerAdjustment: Number(process.env.MAIN_WALLET_ADJUST_MAX) || 10000,
  maxCreditPerDriverPerDay: Number(process.env.MAIN_WALLET_ADJUST_DAILY_MAX) || 25000,
});

export interface AdjustInput {
  driver_id: string;
  adjustment_type: 'CREDIT' | 'DEBIT';
  amount: number;
  reason_code: MainWalletReason;
  note: string;
  idempotency_key: string;
  admin_id?: string | null;
}

const fail = (statusCode: number, message: string, code?: string) => Object.assign(new Error(message), { statusCode, code });
const toPaise = (rupees: unknown) => Math.round(Number(rupees ?? 0) * 100);
const rupees = (paise: number) => (paise / 100).toFixed(2);

export const MainWalletAdminService = {
  async adjust(input: AdjustInput) {
    const amountPaise = toPaise(input.amount);
    const limits = mainWalletLimits();
    if (amountPaise <= 0) throw fail(400, 'Amount must be more than ₹0');
    if (amountPaise > limits.maxPerAdjustment * 100) {
      throw fail(400, `A single adjustment can be at most ₹${limits.maxPerAdjustment}`, 'ADJUST_LIMIT');
    }
    if (!(input.reason_code in MAIN_WALLET_REASONS)) throw fail(400, 'Unknown reason');

    const client = await getClient();
    let result: {
      already_processed: boolean;
      adjustment: Record<string, any>;
      balance: string;
      fcm_token?: string | null;
    };
    try {
      await client.query('BEGIN');
      // Serialise every adjustment for this driver (also covers drivers with no wallet row yet).
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`main_wallet:${input.driver_id}`]);

      const dup = await client.query(`SELECT * FROM main_wallet_adjustments WHERE idempotency_key = $1`, [
        input.idempotency_key,
      ]);
      if (dup.rows[0]) {
        const prev = dup.rows[0];
        if (
          prev.driver_id !== input.driver_id ||
          prev.adjustment_type !== input.adjustment_type ||
          toPaise(prev.amount) !== amountPaise
        ) {
          throw fail(409, 'This request key was already used for a different adjustment', 'IDEMPOTENCY_MISMATCH');
        }
        const bal = await client.query(`SELECT balance FROM driver_wallets WHERE driver_id = $1`, [input.driver_id]);
        await client.query('COMMIT');
        return {
          already_processed: true,
          adjustment: prev,
          balance: rupees(toPaise(bal.rows[0]?.balance)),
        };
      }

      const driver = await client.query(
        `SELECT id, fcm_token, is_deleted FROM drivers WHERE id = $1`,
        [input.driver_id]
      );
      if (!driver.rows[0] || driver.rows[0].is_deleted) throw fail(404, 'Driver not found');

      if (input.adjustment_type === 'CREDIT') {
        const today = await client.query(
          `SELECT COALESCE(SUM(amount), 0) AS total FROM main_wallet_adjustments
            WHERE driver_id = $1 AND adjustment_type = 'CREDIT' AND created_at >= date_trunc('day', NOW())`,
          [input.driver_id]
        );
        if (toPaise(today.rows[0].total) + amountPaise > limits.maxCreditPerDriverPerDay * 100) {
          throw fail(
            400,
            `Daily limit reached: at most ₹${limits.maxCreditPerDriverPerDay} can be added to one driver per day`,
            'DAILY_LIMIT'
          );
        }
      }

      await client.query(
        `INSERT INTO driver_wallets (driver_id, balance, created_at, updated_at)
         VALUES ($1, 0, NOW(), NOW()) ON CONFLICT (driver_id) DO NOTHING`,
        [input.driver_id]
      );
      const wallet = await client.query(`SELECT balance FROM driver_wallets WHERE driver_id = $1 FOR UPDATE`, [
        input.driver_id,
      ]);
      const beforePaise = toPaise(wallet.rows[0].balance);
      const deltaPaise = input.adjustment_type === 'CREDIT' ? amountPaise : -amountPaise;
      const afterPaise = beforePaise + deltaPaise;
      if (afterPaise < 0) {
        throw fail(400, `Not enough balance to deduct. Current balance is ₹${rupees(beforePaise)}`, 'INSUFFICIENT_BALANCE');
      }

      const referenceId = `MWA-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const label = MAIN_WALLET_REASONS[input.reason_code];
      // What the driver sees in their wallet history (the admin note stays internal).
      const description =
        input.adjustment_type === 'CREDIT' ? `Added by T2Drive: ${label}` : `Deducted by T2Drive: ${label}`;

      await client.query(`UPDATE driver_wallets SET balance = $1, updated_at = NOW() WHERE driver_id = $2`, [
        rupees(afterPaise),
        input.driver_id,
      ]);
      // Keep the denormalised copy on drivers in step, as the other wallet writes do.
      await client.query(`UPDATE drivers SET wallet_balance = COALESCE(wallet_balance, 0) + $1 WHERE id = $2`, [
        rupees(deltaPaise),
        input.driver_id,
      ]);
      await client.query(
        `INSERT INTO driver_wallet_transactions
           (driver_id, amount, transaction_type, description, reference_id,
            balance_before, balance_after, source, admin_id, idempotency_key, metadata, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'ADMIN_ADJUSTMENT', $8, $9, $10, NOW())`,
        [
          input.driver_id,
          rupees(deltaPaise),
          input.adjustment_type === 'CREDIT' ? 'ADMIN_CREDIT' : 'ADMIN_DEBIT',
          description,
          referenceId,
          rupees(beforePaise),
          rupees(afterPaise),
          input.admin_id || null,
          `mwa:${input.idempotency_key}`,
          JSON.stringify({ reason_code: input.reason_code }),
        ]
      );
      const adj = await client.query(
        `INSERT INTO main_wallet_adjustments
           (driver_id, adjustment_type, amount, reason_code, note, balance_before, balance_after,
            admin_id, idempotency_key, reference_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          input.driver_id,
          input.adjustment_type,
          rupees(amountPaise),
          input.reason_code,
          input.note.trim(),
          rupees(beforePaise),
          rupees(afterPaise),
          input.admin_id || null,
          input.idempotency_key,
          referenceId,
        ]
      );
      await client.query('COMMIT');
      result = {
        already_processed: false,
        adjustment: adj.rows[0],
        balance: rupees(afterPaise),
        fcm_token: driver.rows[0].fcm_token,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    logger.info(
      `💰 Main wallet ${input.adjustment_type} ₹${rupees(amountPaise)} for driver ${input.driver_id} by admin ${input.admin_id ?? '?'} (${input.reason_code}, ${result.adjustment.reference_id})`
    );

    // Tell the driver app (live refresh + push). Failures here never undo the adjustment.
    try {
      emitToRoom(`driver_${input.driver_id}`, 'MAIN_WALLET_UPDATED', {
        balance: result.balance,
        amount: rupees(amountPaise),
        adjustment_type: input.adjustment_type,
        reference_id: result.adjustment.reference_id,
      });
    } catch (e: any) {
      logger.debug(`Skipped MAIN_WALLET_UPDATED emit: ${e?.message}`);
    }
    if (result.fcm_token) {
      const send =
        input.adjustment_type === 'CREDIT' ? DriverNotifications.walletCredited : DriverNotifications.walletDebited;
      Promise.resolve(send(result.fcm_token, rupees(amountPaise), result.balance)).catch((e: any) =>
        logger.warn(`Main wallet push failed for driver ${input.driver_id}: ${e?.message}`)
      );
    }

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { fcm_token: _omit, ...publicResult } = result;
    return publicResult;
  },
};
