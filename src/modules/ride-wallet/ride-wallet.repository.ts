// src/modules/ride-wallet/ride-wallet.repository.ts
import { PoolClient } from 'pg';
import crypto from 'crypto';
import { query, getClient } from '../../shared/database';
import { logger } from '../../shared/logger';
import {
  DEFAULT_RIDE_WALLET_CONFIG,
  DriverRideWallet,
  RideRechargePayment,
  RideRechargePlan,
  RideWalletConfig,
  RideWalletSummary,
  RideWalletTransaction,
  fromPaise,
  roundCurrency,
  toPaise,
} from './ride-wallet.model';

function mapPlanRow(row: any): RideRechargePlan {
  const rechargeAmount = roundCurrency(row.recharge_amount);
  const multiplier = Number(row.conversion_multiplier) || 10;
  const rideValue = roundCurrency(row.ride_value || fromPaise(Math.round(toPaise(rechargeAmount) * multiplier)));
  return {
    id: Number(row.id),
    plan_name: row.plan_name,
    description: row.description || null,
    recharge_amount: rechargeAmount,
    ride_value: rideValue,
    conversion_multiplier: multiplier,
    is_active: row.is_active !== false,
    display_order: Number(row.display_order) || 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mapWalletRow(row: any): DriverRideWallet {
  return {
    id: row.id,
    driver_id: row.driver_id,
    available_balance: roundCurrency(row.available_balance),
    total_credited: roundCurrency(row.total_credited),
    total_deducted: roundCurrency(row.total_deducted),
    last_recharge_at: row.last_recharge_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mapPaymentRow(row: any): RideRechargePayment {
  return {
    id: row.id,
    driver_id: row.driver_id,
    recharge_plan_id: Number(row.recharge_plan_id),
    actual_payment_amount: roundCurrency(row.actual_payment_amount),
    ride_value: roundCurrency(row.ride_value),
    conversion_multiplier: Number(row.conversion_multiplier) || 10,
    currency: row.currency || 'INR',
    payment_gateway: row.payment_gateway || 'RAZORPAY',
    gateway_order_id: row.gateway_order_id,
    gateway_payment_id: row.gateway_payment_id || null,
    gateway_signature: row.gateway_signature || null,
    gateway_signature_verified: Boolean(row.gateway_signature_verified),
    payment_status: row.payment_status,
    wallet_credit_status: row.wallet_credit_status,
    idempotency_key: row.idempotency_key || null,
    applied_promo_id: row.applied_promo_id ? Number(row.applied_promo_id) : null,
    promo_code: row.promo_code || null,
    bonus_ride_value: roundCurrency(row.bonus_ride_value || 0),
    failure_reason: row.failure_reason || null,
    gateway_payload: row.gateway_payload || undefined,
    credited_at: row.credited_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mapTransactionRow(row: any): RideWalletTransaction {
  return {
    id: row.id,
    driver_id: row.driver_id,
    wallet_id: row.wallet_id,
    transaction_reference: row.transaction_reference,
    transaction_type: row.transaction_type,
    source: row.source,
    amount: roundCurrency(row.amount),
    actual_payment_amount:
      row.actual_payment_amount !== null && row.actual_payment_amount !== undefined
        ? roundCurrency(row.actual_payment_amount)
        : null,
    balance_before: roundCurrency(row.balance_before),
    balance_after: roundCurrency(row.balance_after),
    payment_reference: row.payment_reference || null,
    recharge_payment_id: row.recharge_payment_id || null,
    ride_id: row.ride_id || null,
    status: row.status,
    description: row.description,
    idempotency_key: row.idempotency_key || null,
    metadata: row.metadata || undefined,
    created_at: row.created_at,
  };
}

function buildTxRef(prefix: string): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rnd = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}-${ts}-${rnd}`;
}

export const RideWalletRepository = {
  async getConfig(): Promise<RideWalletConfig> {
    try {
      const res = await query(`SELECT value FROM system_config WHERE key = 'ride_wallet_config' LIMIT 1`);
      const val = res.rows[0]?.value;
      if (!val || typeof val !== 'object') {
        return { ...DEFAULT_RIDE_WALLET_CONFIG };
      }
      return {
        low_balance_threshold: Number(
          val.low_balance_threshold ?? DEFAULT_RIDE_WALLET_CONFIG.low_balance_threshold
        ),
        min_required_balance: Number(
          val.min_required_balance ?? DEFAULT_RIDE_WALLET_CONFIG.min_required_balance
        ),
        default_conversion_multiplier: Number(
          val.default_conversion_multiplier ?? DEFAULT_RIDE_WALLET_CONFIG.default_conversion_multiplier
        ),
        deduction_mode: val.deduction_mode || DEFAULT_RIDE_WALLET_CONFIG.deduction_mode,
        commission_percentage: Number(
          val.commission_percentage ?? DEFAULT_RIDE_WALLET_CONFIG.commission_percentage
        ),
        flat_ride_charge: Number(
          val.flat_ride_charge ?? DEFAULT_RIDE_WALLET_CONFIG.flat_ride_charge
        ),
        min_ride_charge: Number(
          val.min_ride_charge ?? DEFAULT_RIDE_WALLET_CONFIG.min_ride_charge
        ),
        max_ride_charge:
          val.max_ride_charge !== null && val.max_ride_charge !== undefined
            ? Number(val.max_ride_charge)
            : null,
        use_trip_platform_fee: Boolean(
          val.use_trip_platform_fee ?? DEFAULT_RIDE_WALLET_CONFIG.use_trip_platform_fee
        ),
      };
    } catch (err: any) {
      logger.warn(`Failed to load ride_wallet_config, using defaults: ${err.message}`);
      return { ...DEFAULT_RIDE_WALLET_CONFIG };
    }
  },

  async updateConfig(patch: Partial<RideWalletConfig>): Promise<RideWalletConfig> {
    const current = await this.getConfig();
    const merged: RideWalletConfig = { ...current, ...patch };
    await query(
      `INSERT INTO system_config (key, value, description, created_at, updated_at)
       VALUES ('ride_wallet_config', $1::jsonb, 'Configuration for T2Drive 10x recharge-based ride-value wallet', NOW(), NOW())
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
      [JSON.stringify(merged)]
    );
    return merged;
  },

  async getRechargePlans(includeInactive = false): Promise<RideRechargePlan[]> {
    const sql = includeInactive
      ? `SELECT * FROM ride_recharge_plans ORDER BY display_order ASC, recharge_amount ASC, id ASC`
      : `SELECT * FROM ride_recharge_plans WHERE is_active = true ORDER BY display_order ASC, recharge_amount ASC, id ASC`;
    const res = await query(sql);
    return res.rows.map(mapPlanRow);
  },

  async getRechargePlanById(id: number, activeOnly = true): Promise<RideRechargePlan | null> {
    const sql = activeOnly
      ? `SELECT * FROM ride_recharge_plans WHERE id = $1 AND is_active = true LIMIT 1`
      : `SELECT * FROM ride_recharge_plans WHERE id = $1 LIMIT 1`;
    const res = await query(sql, [id]);
    return res.rows[0] ? mapPlanRow(res.rows[0]) : null;
  },

  async createRechargePlan(data: {
    plan_name: string;
    description?: string | null;
    recharge_amount: number;
    conversion_multiplier?: number;
    ride_value?: number;
    is_active?: boolean;
    display_order?: number;
  }): Promise<RideRechargePlan> {
    const rechargeAmount = roundCurrency(data.recharge_amount);
    const multiplier = Number(data.conversion_multiplier || 10);
    const rideValue = roundCurrency(
      data.ride_value ?? fromPaise(Math.round(toPaise(rechargeAmount) * multiplier))
    );
    const res = await query(
      `INSERT INTO ride_recharge_plans
       (plan_name, description, recharge_amount, ride_value, conversion_multiplier, is_active, display_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        data.plan_name,
        data.description || null,
        rechargeAmount.toFixed(2),
        rideValue.toFixed(2),
        multiplier.toFixed(2),
        data.is_active ?? true,
        data.display_order ?? 0,
      ]
    );
    return mapPlanRow(res.rows[0]);
  },

  async updateRechargePlan(
    id: number,
    data: Partial<{
      plan_name: string;
      description: string | null;
      recharge_amount: number;
      conversion_multiplier: number;
      ride_value: number;
      is_active: boolean;
      display_order: number;
    }>
  ): Promise<RideRechargePlan | null> {
    const existing = await this.getRechargePlanById(id, false);
    if (!existing) return null;

    const rechargeAmount = roundCurrency(data.recharge_amount ?? existing.recharge_amount);
    const multiplier = Number(data.conversion_multiplier ?? existing.conversion_multiplier);
    const rideValue = roundCurrency(
      data.ride_value ?? fromPaise(Math.round(toPaise(rechargeAmount) * multiplier))
    );

    const res = await query(
      `UPDATE ride_recharge_plans
       SET plan_name = $1,
           description = $2,
           recharge_amount = $3,
           ride_value = $4,
           conversion_multiplier = $5,
           is_active = $6,
           display_order = $7,
           updated_at = NOW()
       WHERE id = $8
       RETURNING *`,
      [
        data.plan_name ?? existing.plan_name,
        data.description !== undefined ? data.description : existing.description,
        rechargeAmount.toFixed(2),
        rideValue.toFixed(2),
        multiplier.toFixed(2),
        data.is_active ?? existing.is_active,
        data.display_order ?? existing.display_order,
        id,
      ]
    );
    return res.rows[0] ? mapPlanRow(res.rows[0]) : null;
  },

  async ensureWalletForDriver(
    driverId: string,
    client?: PoolClient,
    lockForUpdate = false
  ): Promise<DriverRideWallet> {
    const q = client ? client.query.bind(client) : query;
    await q(
      `INSERT INTO driver_ride_wallets (driver_id, available_balance, total_credited, total_deducted)
       VALUES ($1, 0.00, 0.00, 0.00)
       ON CONFLICT (driver_id) DO NOTHING`,
      [driverId]
    );
    const lockSql = lockForUpdate ? 'FOR UPDATE' : '';
    const res = await q(
      `SELECT * FROM driver_ride_wallets WHERE driver_id = $1 ${lockSql}`,
      [driverId]
    );
    return mapWalletRow(res.rows[0]);
  },

  async getWalletSummary(driverId: string): Promise<RideWalletSummary> {
    const [wallet, cfg] = await Promise.all([
      this.ensureWalletForDriver(driverId),
      this.getConfig(),
    ]);
    return {
      available_balance: wallet.available_balance,
      total_credited: wallet.total_credited,
      total_deducted: wallet.total_deducted,
      low_balance_threshold: cfg.low_balance_threshold,
      min_required_balance: cfg.min_required_balance,
      last_recharge_at: wallet.last_recharge_at
        ? new Date(wallet.last_recharge_at).toISOString()
        : null,
    };
  },

  async getTransactions(
    driverId: string,
    opts: { limit?: number; offset?: number; type?: string; source?: string }
  ): Promise<{ transactions: RideWalletTransaction[]; total: number }> {
    const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 100);
    const offset = Math.max(Number(opts.offset) || 0, 0);

    const conditions = ['t.driver_id = $1'];
    const params: any[] = [driverId];

    if (opts.type && opts.type !== 'ALL') {
      params.push(opts.type);
      conditions.push(`t.transaction_type = $${params.length}`);
    }
    if (opts.source && opts.source !== 'ALL') {
      params.push(opts.source);
      conditions.push(`t.source = $${params.length}`);
    }

    const whereSql = conditions.join(' AND ');
    const listParams = [...params, limit, offset];

    const [rowsRes, countRes] = await Promise.all([
      query(
        `SELECT t.*,
                COALESCE(t.actual_payment_amount, p.actual_payment_amount) AS actual_payment_amount,
                tr.trip_code
         FROM ride_wallet_transactions t
         LEFT JOIN ride_recharge_payments p ON t.recharge_payment_id = p.id
         LEFT JOIN trips tr ON t.ride_id = tr.trip_id
         WHERE ${whereSql}
         ORDER BY t.created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        listParams
      ),
      query(`SELECT COUNT(*)::int AS total FROM ride_wallet_transactions t WHERE ${whereSql}`, params),
    ]);

    return {
      transactions: rowsRes.rows.map((r) => ({
        ...mapTransactionRow(r),
        ...(r.trip_code ? { trip_code: r.trip_code } : {}),
      })),
      total: countRes.rows[0]?.total || 0,
    };
  },

  async findPaymentByOrderId(orderId: string): Promise<RideRechargePayment | null> {
    const res = await query(
      `SELECT * FROM ride_recharge_payments WHERE gateway_order_id = $1 LIMIT 1`,
      [orderId]
    );
    return res.rows[0] ? mapPaymentRow(res.rows[0]) : null;
  },

  async findPaymentByIdempotencyKey(
    driverId: string,
    idempotencyKey: string
  ): Promise<RideRechargePayment | null> {
    const res = await query(
      `SELECT * FROM ride_recharge_payments
       WHERE driver_id = $1 AND idempotency_key = $2
       ORDER BY created_at DESC LIMIT 1`,
      [driverId, idempotencyKey]
    );
    return res.rows[0] ? mapPaymentRow(res.rows[0]) : null;
  },

  async createRechargePayment(data: {
    driver_id: string;
    recharge_plan_id: number;
    actual_payment_amount: number;
    ride_value: number;
    conversion_multiplier: number;
    gateway_order_id: string;
    idempotency_key?: string | null;
    applied_promo_id?: number | null;
    promo_code?: string | null;
    bonus_ride_value?: number;
    gateway_payload?: any;
  }): Promise<RideRechargePayment> {
    const res = await query(
      `INSERT INTO ride_recharge_payments
       (driver_id, recharge_plan_id, actual_payment_amount, ride_value, conversion_multiplier,
        currency, payment_gateway, gateway_order_id, payment_status, wallet_credit_status,
        idempotency_key, applied_promo_id, promo_code, bonus_ride_value, gateway_payload)
       VALUES ($1, $2, $3, $4, $5, 'INR', 'RAZORPAY', $6, 'CREATED', 'PENDING', $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        data.driver_id,
        data.recharge_plan_id,
        roundCurrency(data.actual_payment_amount).toFixed(2),
        roundCurrency(data.ride_value).toFixed(2),
        Number(data.conversion_multiplier).toFixed(2),
        data.gateway_order_id,
        data.idempotency_key || null,
        data.applied_promo_id || null,
        data.promo_code || null,
        roundCurrency(data.bonus_ride_value || 0).toFixed(2),
        data.gateway_payload ? JSON.stringify(data.gateway_payload) : null,
      ]
    );
    return mapPaymentRow(res.rows[0]);
  },

  async updateRechargePaymentStatus(
    orderId: string,
    updates: {
      payment_status: 'CREATED' | 'PENDING' | 'PAID' | 'FAILED' | 'CANCELLED';
      wallet_credit_status?: 'PENDING' | 'CREDITED' | 'FAILED';
      gateway_payment_id?: string | null;
      gateway_signature?: string | null;
      gateway_signature_verified?: boolean;
      failure_reason?: string | null;
      gateway_payload?: any;
    }
  ): Promise<RideRechargePayment | null> {
    const res = await query(
      `UPDATE ride_recharge_payments
       SET payment_status = $1,
           wallet_credit_status = COALESCE($2, wallet_credit_status),
           gateway_payment_id = COALESCE($3, gateway_payment_id),
           gateway_signature = COALESCE($4, gateway_signature),
           gateway_signature_verified = COALESCE($5, gateway_signature_verified),
           failure_reason = COALESCE($6, failure_reason),
           gateway_payload = COALESCE($7::jsonb, gateway_payload),
           updated_at = NOW()
       WHERE gateway_order_id = $8
         AND wallet_credit_status <> 'CREDITED'
       RETURNING *`,
      [
        updates.payment_status,
        updates.wallet_credit_status || null,
        updates.gateway_payment_id || null,
        updates.gateway_signature || null,
        updates.gateway_signature_verified ?? null,
        updates.failure_reason || null,
        updates.gateway_payload ? JSON.stringify(updates.gateway_payload) : null,
        orderId,
      ]
    );
    return res.rows[0] ? mapPaymentRow(res.rows[0]) : await this.findPaymentByOrderId(orderId);
  },

  /**
   * Atomically credits driver's Ride-Value Wallet inside a serializable row-locked transaction.
   * Safe against concurrent /verify calls and Razorpay webhook retries.
   */
  async creditWalletForRechargePayment(params: {
    orderId: string;
    gatewayPaymentId: string;
    gatewaySignature?: string | null;
    signatureVerified: boolean;
    gatewayPayload?: any;
    verificationSource: string;
  }): Promise<{
    alreadyCredited: boolean;
    payment: RideRechargePayment;
    wallet: DriverRideWallet;
    transaction: RideWalletTransaction | null;
  }> {
    const client = await getClient();
    try {
      await client.query('BEGIN');

      const payRes = await client.query(
        `SELECT p.*, rp.plan_name
         FROM ride_recharge_payments p
         LEFT JOIN ride_recharge_plans rp ON p.recharge_plan_id = rp.id
         WHERE p.gateway_order_id = $1
         FOR UPDATE OF p`,
        [params.orderId]
      );

      if (payRes.rows.length === 0) {
        throw { statusCode: 404, message: `Recharge order ${params.orderId} not found` };
      }

      const lockedPayment = payRes.rows[0];
      if (lockedPayment.wallet_credit_status === 'CREDITED') {
        const wallet = await this.ensureWalletForDriver(lockedPayment.driver_id, client, false);
        const existingTxnRes = await client.query(
          `SELECT * FROM ride_wallet_transactions
           WHERE recharge_payment_id = $1 AND source = 'RECHARGE' AND status = 'COMPLETED'
           LIMIT 1`,
          [lockedPayment.id]
        );
        await client.query('COMMIT');
        return {
          alreadyCredited: true,
          payment: mapPaymentRow(lockedPayment),
          wallet,
          transaction: existingTxnRes.rows[0] ? mapTransactionRow(existingTxnRes.rows[0]) : null,
        };
      }

      const walletBefore = await this.ensureWalletForDriver(lockedPayment.driver_id, client, true);
      const rideValuePaise = toPaise(lockedPayment.ride_value);
      const bonusValuePaise = Math.max(0, toPaise(lockedPayment.bonus_ride_value || 0));
      const actualPaymentAmount = roundCurrency(lockedPayment.actual_payment_amount);
      if (rideValuePaise <= 0) {
        throw { statusCode: 400, message: 'Invalid ride value on recharge payment record' };
      }

      const balanceBeforePaise = toPaise(walletBefore.available_balance);
      const balanceAfterRechargePaise = balanceBeforePaise + rideValuePaise;
      const balanceAfterTotalPaise = balanceAfterRechargePaise + bonusValuePaise;
      const totalCreditedPaise =
        toPaise(walletBefore.total_credited) + rideValuePaise + bonusValuePaise;

      const balanceBefore = fromPaise(balanceBeforePaise);
      const balanceAfterRecharge = fromPaise(balanceAfterRechargePaise);
      const balanceAfterTotal = fromPaise(balanceAfterTotalPaise);
      const totalCredited = fromPaise(totalCreditedPaise);
      const rideValue = fromPaise(rideValuePaise);
      const bonusValue = fromPaise(bonusValuePaise);

      const txReference = buildTxRef('RWL-CR');
      const idempotencyKey = `recharge_credit_${lockedPayment.id}`;
      const planLabel = lockedPayment.plan_name || `₹${actualPaymentAmount} Recharge`;

      const txnRes = await client.query(
        `INSERT INTO ride_wallet_transactions
         (driver_id, wallet_id, transaction_reference, transaction_type, source,
          amount, actual_payment_amount, balance_before, balance_after,
          payment_reference, recharge_payment_id, ride_id, status, description,
          idempotency_key, metadata)
         VALUES ($1, $2, $3, 'CREDIT', 'RECHARGE',
                 $4, $5, $6, $7,
                 $8, $9, NULL, 'COMPLETED', $10,
                 $11, $12)
         RETURNING *`,
        [
          lockedPayment.driver_id,
          walletBefore.id,
          txReference,
          rideValue.toFixed(2),
          actualPaymentAmount.toFixed(2),
          balanceBefore.toFixed(2),
          balanceAfterRecharge.toFixed(2),
          params.gatewayPaymentId,
          lockedPayment.id,
          `Recharged ₹${actualPaymentAmount.toFixed(0)} (${planLabel}) — ₹${rideValue.toLocaleString('en-IN')} ride value credited`,
          idempotencyKey,
          JSON.stringify({
            order_id: params.orderId,
            payment_id: params.gatewayPaymentId,
            conversion_multiplier: Number(lockedPayment.conversion_multiplier) || 10,
            verification_source: params.verificationSource,
          }),
        ]
      );

      // Grant promotional bonus ride value in separate immutable ledger row when promo applied
      if (bonusValuePaise > 0) {
        const promoTxRef = buildTxRef('RWL-PR');
        const promoCodeLabel = lockedPayment.promo_code || 'PROMO';
        await client.query(
          `INSERT INTO ride_wallet_transactions
           (driver_id, wallet_id, transaction_reference, transaction_type, source,
            amount, actual_payment_amount, balance_before, balance_after,
            payment_reference, recharge_payment_id, ride_id, status, description,
            idempotency_key, metadata)
           VALUES ($1, $2, $3, 'CREDIT', 'PROMO_BONUS',
                   $4, NULL, $5, $6,
                   $7, $8, NULL, 'COMPLETED', $9,
                   $10, $11)`,
          [
            lockedPayment.driver_id,
            walletBefore.id,
            promoTxRef,
            bonusValue.toFixed(2),
            balanceAfterRecharge.toFixed(2),
            balanceAfterTotal.toFixed(2),
            promoCodeLabel,
            lockedPayment.id,
            `Promo bonus (${promoCodeLabel}) — ₹${bonusValue.toLocaleString('en-IN')} extra ride value credited`,
            `promo_bonus_${lockedPayment.id}`,
            JSON.stringify({
              applied_promo_id: lockedPayment.applied_promo_id || null,
              promo_code: promoCodeLabel,
              order_id: params.orderId,
            }),
          ]
        );
      }

      if (lockedPayment.applied_promo_id) {
        await client.query(
          `INSERT INTO promo_usage (promo_id, driver_id, payment_id, ride_recharge_payment_id, discount_applied)
           VALUES ($1, $2, NULL, $3, $4)
           ON CONFLICT DO NOTHING`,
          [
            lockedPayment.applied_promo_id,
            lockedPayment.driver_id,
            lockedPayment.id,
            bonusValue.toFixed(2),
          ]
        );
      }

      const updatedWalletRes = await client.query(
        `UPDATE driver_ride_wallets
         SET available_balance = $1,
             total_credited = $2,
             last_recharge_at = NOW(),
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [balanceAfterTotal.toFixed(2), totalCredited.toFixed(2), walletBefore.id]
      );

      const updatedPaymentRes = await client.query(
        `UPDATE ride_recharge_payments
         SET payment_status = 'PAID',
             wallet_credit_status = 'CREDITED',
             gateway_payment_id = $1,
             gateway_signature = COALESCE($2, gateway_signature),
             gateway_signature_verified = (gateway_signature_verified OR $3),
             gateway_payload = COALESCE($4::jsonb, gateway_payload),
             credited_at = NOW(),
             updated_at = NOW()
         WHERE id = $5
         RETURNING *`,
        [
          params.gatewayPaymentId,
          params.gatewaySignature || null,
          Boolean(params.signatureVerified),
          params.gatewayPayload ? JSON.stringify(params.gatewayPayload) : null,
          lockedPayment.id,
        ]
      );

      await client.query('COMMIT');

      return {
        alreadyCredited: false,
        payment: mapPaymentRow(updatedPaymentRes.rows[0]),
        wallet: mapWalletRow(updatedWalletRes.rows[0]),
        transaction: mapTransactionRow(txnRes.rows[0]),
      };
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * Atomically deducts completed-ride charge from driver's Ride-Value Wallet.
   * Enforces idempotency per ride_id and guarantees non-negative available_balance.
   */
  async deductWalletForCompletedRide(params: {
    driverId: string;
    rideId: string;
    requestedCharge: number;
    description?: string;
    idempotencyKey?: string;
    metadata?: any;
  }): Promise<{
    alreadyDeducted: boolean;
    deductedAmount: number;
    requestedCharge: number;
    shortfallAmount: number;
    wallet: DriverRideWallet;
    transaction: RideWalletTransaction | null;
  }> {
    const client = await getClient();
    try {
      await client.query('BEGIN');

      const walletBefore = await this.ensureWalletForDriver(params.driverId, client, true);

      const existingTxnRes = await client.query(
        `SELECT * FROM ride_wallet_transactions
         WHERE ride_id = $1 AND source = 'COMPLETED_RIDE' AND status = 'COMPLETED'
         LIMIT 1`,
        [params.rideId]
      );

      if (existingTxnRes.rows.length > 0) {
        const existingTxn = mapTransactionRow(existingTxnRes.rows[0]);
        await client.query('COMMIT');
        return {
          alreadyDeducted: true,
          deductedAmount: existingTxn.amount,
          requestedCharge: roundCurrency(params.requestedCharge),
          shortfallAmount: Number(existingTxn.metadata?.shortfall_amount || 0),
          wallet: walletBefore,
          transaction: existingTxn,
        };
      }

      const balanceBeforePaise = toPaise(walletBefore.available_balance);
      const requestedPaise = Math.max(0, toPaise(params.requestedCharge));
      const deductPaise = Math.min(balanceBeforePaise, requestedPaise);
      const shortfallPaise = requestedPaise - deductPaise;
      const balanceAfterPaise = balanceBeforePaise - deductPaise;

      if (deductPaise <= 0) {
        await client.query('COMMIT');
        return {
          alreadyDeducted: false,
          deductedAmount: 0,
          requestedCharge: fromPaise(requestedPaise),
          shortfallAmount: fromPaise(shortfallPaise),
          wallet: walletBefore,
          transaction: null,
        };
      }

      const balanceBefore = fromPaise(balanceBeforePaise);
      const balanceAfter = fromPaise(balanceAfterPaise);
      const deductedAmount = fromPaise(deductPaise);
      const shortfallAmount = fromPaise(shortfallPaise);
      const totalDeducted = fromPaise(toPaise(walletBefore.total_deducted) + deductPaise);

      const txReference = buildTxRef('RWL-DR');
      const idempotencyKey = params.idempotencyKey || `ride_deduction_${params.rideId}`;

      const txnRes = await client.query(
        `INSERT INTO ride_wallet_transactions
         (driver_id, wallet_id, transaction_reference, transaction_type, source,
          amount, actual_payment_amount, balance_before, balance_after,
          payment_reference, recharge_payment_id, ride_id, status, description,
          idempotency_key, metadata)
         VALUES ($1, $2, $3, 'DEBIT', 'COMPLETED_RIDE',
                 $4, NULL, $5, $6,
                 $7, NULL, $8, 'COMPLETED', $9,
                 $10, $11)
         RETURNING *`,
        [
          params.driverId,
          walletBefore.id,
          txReference,
          deductedAmount.toFixed(2),
          balanceBefore.toFixed(2),
          balanceAfter.toFixed(2),
          params.rideId,
          params.rideId,
          params.description || `Completed ride charge (Ride ${params.rideId.slice(0, 8)})`,
          idempotencyKey,
          JSON.stringify({
            ...(params.metadata || {}),
            requested_charge: fromPaise(requestedPaise),
            deducted_amount: deductedAmount,
            shortfall_amount: shortfallAmount,
          }),
        ]
      );

      const updatedWalletRes = await client.query(
        `UPDATE driver_ride_wallets
         SET available_balance = $1,
             total_deducted = $2,
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [balanceAfter.toFixed(2), totalDeducted.toFixed(2), walletBefore.id]
      );

      await client.query('COMMIT');

      return {
        alreadyDeducted: false,
        deductedAmount,
        requestedCharge: fromPaise(requestedPaise),
        shortfallAmount,
        wallet: mapWalletRow(updatedWalletRes.rows[0]),
        transaction: mapTransactionRow(txnRes.rows[0]),
      };
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  },

  async applyAdminAdjustment(params: {
    driverId: string;
    adjustmentType: 'CREDIT' | 'DEBIT';
    amount: number;
    reason: string;
    adminId?: string;
    idempotencyKey?: string;
  }): Promise<{
    alreadyProcessed: boolean;
    wallet: DriverRideWallet;
    transaction: RideWalletTransaction;
  }> {
    const client = await getClient();
    try {
      await client.query('BEGIN');

      if (params.idempotencyKey) {
        const existingRes = await client.query(
          `SELECT * FROM ride_wallet_transactions WHERE idempotency_key = $1 LIMIT 1`,
          [params.idempotencyKey]
        );
        if (existingRes.rows.length > 0) {
          const wallet = await this.ensureWalletForDriver(params.driverId, client, false);
          await client.query('COMMIT');
          return {
            alreadyProcessed: true,
            wallet,
            transaction: mapTransactionRow(existingRes.rows[0]),
          };
        }
      }

      const walletBefore = await this.ensureWalletForDriver(params.driverId, client, true);
      const balanceBeforePaise = toPaise(walletBefore.available_balance);
      const deltaPaise = toPaise(params.amount);

      if (deltaPaise <= 0) {
        throw { statusCode: 400, message: 'Adjustment amount must be positive' };
      }

      let balanceAfterPaise: number;
      let totalCreditedPaise = toPaise(walletBefore.total_credited);
      let totalDeductedPaise = toPaise(walletBefore.total_deducted);

      if (params.adjustmentType === 'CREDIT') {
        balanceAfterPaise = balanceBeforePaise + deltaPaise;
        totalCreditedPaise += deltaPaise;
      } else {
        if (balanceBeforePaise < deltaPaise) {
          throw {
            statusCode: 400,
            message: `Insufficient wallet balance (${walletBefore.available_balance}) for debit adjustment (${fromPaise(deltaPaise)})`,
          };
        }
        balanceAfterPaise = balanceBeforePaise - deltaPaise;
        totalDeductedPaise += deltaPaise;
      }

      const amount = fromPaise(deltaPaise);
      const balanceBefore = fromPaise(balanceBeforePaise);
      const balanceAfter = fromPaise(balanceAfterPaise);
      const txRef = buildTxRef('RWL-ADJ');

      const txnRes = await client.query(
        `INSERT INTO ride_wallet_transactions
         (driver_id, wallet_id, transaction_reference, transaction_type, source,
          amount, actual_payment_amount, balance_before, balance_after,
          payment_reference, recharge_payment_id, ride_id, status, description,
          idempotency_key, metadata)
         VALUES ($1, $2, $3, 'ADJUSTMENT', 'ADMIN_ADJUSTMENT',
                 $4, NULL, $5, $6,
                 $7, NULL, NULL, 'COMPLETED', $8,
                 $9, $10)
         RETURNING *`,
        [
          params.driverId,
          walletBefore.id,
          txRef,
          amount.toFixed(2),
          balanceBefore.toFixed(2),
          balanceAfter.toFixed(2),
          params.adminId || null,
          `${params.adjustmentType} adjustment: ${params.reason}`,
          params.idempotencyKey || null,
          JSON.stringify({
            adjustment_type: params.adjustmentType,
            admin_id: params.adminId || null,
            reason: params.reason,
          }),
        ]
      );

      const updatedWalletRes = await client.query(
        `UPDATE driver_ride_wallets
         SET available_balance = $1,
             total_credited = $2,
             total_deducted = $3,
             updated_at = NOW()
         WHERE id = $4
         RETURNING *`,
        [
          balanceAfter.toFixed(2),
          fromPaise(totalCreditedPaise).toFixed(2),
          fromPaise(totalDeductedPaise).toFixed(2),
          walletBefore.id,
        ]
      );

      await client.query('COMMIT');

      return {
        alreadyProcessed: false,
        wallet: mapWalletRow(updatedWalletRes.rows[0]),
        transaction: mapTransactionRow(txnRes.rows[0]),
      };
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * Credits a referral or referee reward directly to driver_ride_wallets (1x bonus ride value,
   * never mixed with actual Razorpay payments or legacy driver_wallets).
   */
  async creditReferralReward(params: {
    driverId: string;
    amount: number;
    referralId: string;
    rewardRole: 'REFERRER' | 'REFEREE';
    description: string;
    metadata?: any;
    client?: PoolClient;
  }): Promise<{
    alreadyCredited: boolean;
    wallet: DriverRideWallet;
    transaction: RideWalletTransaction | null;
  }> {
    const ownsClient = !params.client;
    const client = params.client || (await getClient());

    try {
      if (ownsClient) await client.query('BEGIN');

      const idempotencyKey = `referral_${params.rewardRole.toLowerCase()}_${params.referralId}`;
      const walletBefore = await this.ensureWalletForDriver(params.driverId, client, true);

      const existingRes = await client.query(
        `SELECT * FROM ride_wallet_transactions WHERE idempotency_key = $1 LIMIT 1`,
        [idempotencyKey]
      );
      if (existingRes.rows.length > 0) {
        if (ownsClient) await client.query('COMMIT');
        return {
          alreadyCredited: true,
          wallet: walletBefore,
          transaction: mapTransactionRow(existingRes.rows[0]),
        };
      }

      const amountPaise = toPaise(params.amount);
      if (amountPaise <= 0) {
        throw { statusCode: 400, message: 'Referral reward amount must be positive' };
      }

      const balanceBeforePaise = toPaise(walletBefore.available_balance);
      const balanceAfterPaise = balanceBeforePaise + amountPaise;
      const totalCreditedPaise = toPaise(walletBefore.total_credited) + amountPaise;

      const amount = fromPaise(amountPaise);
      const balanceBefore = fromPaise(balanceBeforePaise);
      const balanceAfter = fromPaise(balanceAfterPaise);
      const totalCredited = fromPaise(totalCreditedPaise);
      const txRef = buildTxRef('RWL-RF');

      const txnRes = await client.query(
        `INSERT INTO ride_wallet_transactions
         (driver_id, wallet_id, transaction_reference, transaction_type, source,
          amount, actual_payment_amount, balance_before, balance_after,
          payment_reference, recharge_payment_id, ride_id, status, description,
          idempotency_key, metadata)
         VALUES ($1, $2, $3, 'CREDIT', 'REFERRAL_REWARD',
                 $4, NULL, $5, $6,
                 $7, NULL, NULL, 'COMPLETED', $8,
                 $9, $10)
         RETURNING *`,
        [
          params.driverId,
          walletBefore.id,
          txRef,
          amount.toFixed(2),
          balanceBefore.toFixed(2),
          balanceAfter.toFixed(2),
          params.referralId,
          params.description,
          idempotencyKey,
          JSON.stringify({
            referral_id: params.referralId,
            reward_role: params.rewardRole,
            ...(params.metadata || {}),
          }),
        ]
      );

      const updatedWalletRes = await client.query(
        `UPDATE driver_ride_wallets
         SET available_balance = $1,
             total_credited = $2,
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [balanceAfter.toFixed(2), totalCredited.toFixed(2), walletBefore.id]
      );

      if (ownsClient) await client.query('COMMIT');

      return {
        alreadyCredited: false,
        wallet: mapWalletRow(updatedWalletRes.rows[0]),
        transaction: mapTransactionRow(txnRes.rows[0]),
      };
    } catch (err: any) {
      if (ownsClient) await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      if (ownsClient) client.release();
    }
  },

  async recordWebhookEventIfNew(params: {
    eventId: string;
    eventType: string;
    orderId?: string | null;
    paymentId?: string | null;
    payload?: any;
  }): Promise<boolean> {
    const res = await query(
      `INSERT INTO ride_wallet_webhook_events
       (razorpay_event_id, event_type, gateway_order_id, gateway_payment_id, payload)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (razorpay_event_id) DO NOTHING
       RETURNING id`,
      [
        params.eventId,
        params.eventType,
        params.orderId || null,
        params.paymentId || null,
        params.payload ? JSON.stringify(params.payload) : null,
      ]
    );
    return res.rows.length > 0;
  },
};
