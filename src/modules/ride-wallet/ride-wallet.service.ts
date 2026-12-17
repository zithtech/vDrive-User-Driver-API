// src/modules/ride-wallet/ride-wallet.service.ts
import Razorpay from 'razorpay';
import crypto from 'crypto';
import { query } from '../../shared/database';
import { logger } from '../../shared/logger';
import { emitToRoom } from '../../sockets/socket';
import { DriverNotifications } from '../notifications';
import { PromoService } from '../promos/promo.service';
import { RideWalletRepository } from './ride-wallet.repository';
import {
  RideWalletConfig,
  RideWalletSummary,
  fromPaise,
  roundCurrency,
  toPaise,
} from './ride-wallet.model';

function createRazorpayInstance() {
  const key_id = process.env.RAZORPAY_KEY_ID || '';
  const key_secret = process.env.RAZORPAY_KEY_SECRET || '';
  if (!key_id || !key_secret) {
    throw { statusCode: 500, message: 'Razorpay credentials are not configured on server' };
  }
  return new Razorpay({ key_id, key_secret });
}

function timingSafeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function buildSummaryPayload(
  wallet: {
    available_balance: number;
    total_credited: number;
    total_deducted: number;
    last_recharge_at: string | Date | null;
  },
  cfg: RideWalletConfig
): RideWalletSummary {
  return {
    available_balance: roundCurrency(wallet.available_balance),
    total_credited: roundCurrency(wallet.total_credited),
    total_deducted: roundCurrency(wallet.total_deducted),
    low_balance_threshold: cfg.low_balance_threshold,
    min_required_balance: cfg.min_required_balance,
    last_recharge_at: wallet.last_recharge_at
      ? new Date(wallet.last_recharge_at).toISOString()
      : null,
  };
}

function safeEmitWalletUpdate(
  driverId: string,
  eventName: 'WALLET_CREDITED' | 'WALLET_DEDUCTED' | 'WALLET_UPDATED',
  payload: any
) {
  try {
    emitToRoom(`driver_${driverId}`, eventName, payload);
    if (eventName !== 'WALLET_UPDATED') {
      emitToRoom(`driver_${driverId}`, 'WALLET_UPDATED', payload);
    }
  } catch (err: any) {
    // Socket server may not be initialized in standalone scripts or unit tests
    logger.debug(`Skipped socket emit (${eventName}) for driver ${driverId}: ${err?.message}`);
  }
}

export const RideWalletService = {
  /**
   * Computes final backend settlement charge for a completed ride using integer minor units.
   */
  calculateApplicableRideCharge(trip: any, cfg: RideWalletConfig): number {
    const mode = cfg.deduction_mode || 'PERCENTAGE';
    const totalFare = Math.max(0, roundCurrency(trip?.total_fare ?? 0));
    const tripPlatformFee = Math.max(0, roundCurrency(trip?.platform_fee ?? 0));

    let chargePaise = 0;
    if (mode === 'FLAT') {
      chargePaise = toPaise(Math.max(0, cfg.flat_ride_charge || 0));
    } else if (mode === 'PLATFORM_FEE') {
      chargePaise = toPaise(tripPlatformFee);
    } else if (mode === 'TOTAL_FARE') {
      chargePaise = toPaise(totalFare);
    } else {
      // PERCENTAGE (default): derive driver charge from completed trip fare, with optional platform_fee override
      if (cfg.use_trip_platform_fee && tripPlatformFee > 0) {
        chargePaise = toPaise(tripPlatformFee);
      } else {
        const pct = Math.min(Math.max(Number(cfg.commission_percentage ?? 10), 0), 100);
        chargePaise = Math.round((toPaise(totalFare) * pct) / 100);
      }
    }

    if (totalFare > 0 && cfg.min_ride_charge > 0) {
      chargePaise = Math.max(chargePaise, toPaise(cfg.min_ride_charge));
    }
    if (cfg.max_ride_charge !== null && cfg.max_ride_charge > 0) {
      chargePaise = Math.min(chargePaise, toPaise(cfg.max_ride_charge));
    }

    return fromPaise(Math.max(0, chargePaise));
  },

  async getRechargePlans() {
    const [plans, cfg] = await Promise.all([
      RideWalletRepository.getRechargePlans(false),
      RideWalletRepository.getConfig(),
    ]);
    return { plans, config: { conversion_multiplier: cfg.default_conversion_multiplier } };
  },

  async getBalance(driverId: string) {
    const summary = await RideWalletRepository.getWalletSummary(driverId);
    return {
      available_balance: summary.available_balance,
      low_balance_threshold: summary.low_balance_threshold,
      min_required_balance: summary.min_required_balance,
    };
  },

  async getSummary(driverId: string): Promise<RideWalletSummary> {
    return await RideWalletRepository.getWalletSummary(driverId);
  },

  async getTransactions(
    driverId: string,
    opts: { limit?: number; offset?: number; type?: string; source?: string }
  ) {
    const result = await RideWalletRepository.getTransactions(driverId, opts);
    return {
      transactions: result.transactions,
      total: result.total,
      limit: Number(opts.limit) || 20,
      offset: Number(opts.offset) || 0,
    };
  },

  async checkDriverEligibility(driverId: string, estimatedRideCharge?: number) {
    const summary = await RideWalletRepository.getWalletSummary(driverId);
    const minRequired = Math.max(0, summary.min_required_balance);
    const availablePaise = toPaise(summary.available_balance);
    const requiredPaise = Math.max(
      toPaise(minRequired),
      estimatedRideCharge ? toPaise(estimatedRideCharge) : 0
    );

    const eligible = availablePaise > 0 && availablePaise >= toPaise(minRequired);
    return {
      eligible,
      available_balance: summary.available_balance,
      min_required_balance: minRequired,
      low_balance_threshold: summary.low_balance_threshold,
      is_low_balance: availablePaise <= toPaise(summary.low_balance_threshold),
      covers_estimated_charge: availablePaise >= requiredPaise,
      reason: eligible
        ? null
        : `Insufficient ride wallet balance (₹${summary.available_balance.toFixed(2)}). Minimum ₹${minRequired.toFixed(2)} required. Please recharge to continue.`,
    };
  },

  async createRechargeOrder(
    driverId: string,
    input: { plan_id: number; idempotency_key?: string; promo_code?: string | null }
  ) {
    const driverRes = await query(`SELECT id, status FROM drivers WHERE id = $1 LIMIT 1`, [driverId]);
    if (driverRes.rows.length === 0) {
      throw { statusCode: 404, message: 'Driver not found' };
    }

    const plan = await RideWalletRepository.getRechargePlanById(Number(input.plan_id), true);
    if (!plan) {
      throw { statusCode: 404, message: 'Recharge plan not found or inactive' };
    }

    // Derive actual payment & 10x ride value strictly from DB plan
    const actualPaymentAmount = roundCurrency(plan.recharge_amount);
    const rideValue = roundCurrency(
      plan.ride_value || fromPaise(Math.round(toPaise(actualPaymentAmount) * plan.conversion_multiplier))
    );
    const amountPaise = toPaise(actualPaymentAmount);

    // Optional promo validation -> grants EXTRA promotional ride value upon verified payment
    let appliedPromoId: number | null = null;
    let cleanPromoCode: string | null = null;
    let bonusRideValue = 0;

    if (input.promo_code && String(input.promo_code).trim()) {
      const code = String(input.promo_code).trim().toUpperCase();
      const promoCheck = await PromoService.validatePromo(code, driverId, rideValue);
      if (!promoCheck.isValid || !promoCheck.promo) {
        throw { statusCode: 400, message: promoCheck.message || 'Invalid promo code' };
      }
      appliedPromoId = promoCheck.promo.id;
      cleanPromoCode = promoCheck.promo.code;
      bonusRideValue = roundCurrency(promoCheck.discountAmount || 0);
    }

    if (input.idempotency_key) {
      const existing = await RideWalletRepository.findPaymentByIdempotencyKey(
        driverId,
        input.idempotency_key
      );
      if (existing) {
        if (
          existing.recharge_plan_id === plan.id &&
          (existing.promo_code || null) === cleanPromoCode &&
          existing.payment_status !== 'FAILED' &&
          existing.payment_status !== 'CANCELLED'
        ) {
          const existingBonus = roundCurrency(existing.bonus_ride_value || 0);
          return {
            order_id: existing.gateway_order_id,
            amount_paise: toPaise(existing.actual_payment_amount),
            currency: existing.currency,
            razorpay_key_id: process.env.RAZORPAY_KEY_ID || '',
            actual_payment_amount: existing.actual_payment_amount,
            ride_value: existing.ride_value,
            bonus_ride_value: existingBonus,
            total_ride_value: roundCurrency(existing.ride_value + existingBonus),
            promo_code: existing.promo_code || null,
            plan,
            payment_status: existing.payment_status,
            wallet_credit_status: existing.wallet_credit_status,
          };
        }
        if (existing.wallet_credit_status === 'CREDITED') {
          throw { statusCode: 409, message: 'Duplicate recharge request already completed' };
        }
      }
    }

    const razorpay = createRazorpayInstance();
    const receipt = `rwl_${driverId.slice(0, 8)}_${Date.now()}`;
    const order = await razorpay.orders.create({
      amount: amountPaise,
      currency: 'INR',
      receipt,
      payment_capture: true,
      notes: {
        type: 'RIDE_WALLET_RECHARGE',
        driver_id: driverId,
        plan_id: String(plan.id),
        actual_payment_amount: actualPaymentAmount.toFixed(2),
        ride_value: rideValue.toFixed(2),
        bonus_ride_value: bonusRideValue.toFixed(2),
        ...(cleanPromoCode ? { promo_code: cleanPromoCode } : {}),
        ...(input.idempotency_key ? { idempotency_key: input.idempotency_key } : {}),
      },
    } as any);

    await RideWalletRepository.createRechargePayment({
      driver_id: driverId,
      recharge_plan_id: plan.id,
      actual_payment_amount: actualPaymentAmount,
      ride_value: rideValue,
      conversion_multiplier: plan.conversion_multiplier,
      gateway_order_id: order.id,
      idempotency_key: input.idempotency_key || null,
      applied_promo_id: appliedPromoId,
      promo_code: cleanPromoCode,
      bonus_ride_value: bonusRideValue,
      gateway_payload: order,
    });

    return {
      order_id: order.id,
      amount_paise: amountPaise,
      currency: order.currency || 'INR',
      razorpay_key_id: process.env.RAZORPAY_KEY_ID || '',
      actual_payment_amount: actualPaymentAmount,
      ride_value: rideValue,
      bonus_ride_value: bonusRideValue,
      total_ride_value: roundCurrency(rideValue + bonusRideValue),
      promo_code: cleanPromoCode,
      plan,
    };
  },

  async verifyRechargePayment(
    driverId: string,
    input: {
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
    }
  ) {
    const payment = await RideWalletRepository.findPaymentByOrderId(input.razorpay_order_id);
    if (!payment) {
      throw { statusCode: 404, message: 'Recharge order not found' };
    }
    if (payment.driver_id !== driverId) {
      throw { statusCode: 403, message: 'Unauthorized recharge verification request' };
    }

    const cfg = await RideWalletRepository.getConfig();

    if (payment.wallet_credit_status === 'CREDITED') {
      const summary = await RideWalletRepository.getWalletSummary(driverId);
      const txList = await RideWalletRepository.getTransactions(driverId, {
        limit: 5,
      });
      const matchingTx = txList.transactions.find(
        (t) => t.recharge_payment_id === payment.id && t.source === 'RECHARGE'
      );
      const bonusValue = roundCurrency(payment.bonus_ride_value || 0);
      return {
        payment_status: 'PAID',
        wallet_credit_status: 'CREDITED',
        actual_payment_amount: payment.actual_payment_amount,
        ride_value: payment.ride_value,
        bonus_ride_value: bonusValue,
        promo_code: payment.promo_code || null,
        credited_amount: roundCurrency(payment.ride_value + bonusValue),
        ...summary,
        transaction_reference: matchingTx?.transaction_reference || null,
      };
    }

    const keySecret = process.env.RAZORPAY_KEY_SECRET || '';
    if (!keySecret) {
      throw { statusCode: 500, message: 'Razorpay key secret is not configured' };
    }

    const expectedSig = crypto
      .createHmac('sha256', keySecret)
      .update(`${input.razorpay_order_id}|${input.razorpay_payment_id}`)
      .digest('hex');

    if (!timingSafeEqualHex(expectedSig, input.razorpay_signature)) {
      await RideWalletRepository.updateRechargePaymentStatus(input.razorpay_order_id, {
        payment_status: 'FAILED',
        wallet_credit_status: 'FAILED',
        gateway_payment_id: input.razorpay_payment_id,
        gateway_signature: input.razorpay_signature,
        gateway_signature_verified: false,
        failure_reason: 'Signature verification failed',
      });
      throw { statusCode: 400, message: 'Invalid payment signature' };
    }

    // Trusted server-side gateway verification via Razorpay API
    const razorpay = createRazorpayInstance();
    let gwPayment: any;
    try {
      gwPayment = await razorpay.payments.fetch(input.razorpay_payment_id);
    } catch (err: any) {
      logger.error(
        `Razorpay payments.fetch failed for ${input.razorpay_payment_id}: ${err?.message || err}`
      );
      await RideWalletRepository.updateRechargePaymentStatus(input.razorpay_order_id, {
        payment_status: 'PENDING',
        gateway_payment_id: input.razorpay_payment_id,
        gateway_signature: input.razorpay_signature,
        gateway_signature_verified: true,
        failure_reason: `Gateway fetch pending: ${err?.message || 'Unable to verify status'}`,
      });
      const summary = await RideWalletRepository.getWalletSummary(driverId);
      return {
        payment_status: 'PENDING',
        wallet_credit_status: 'PENDING',
        actual_payment_amount: payment.actual_payment_amount,
        ride_value: payment.ride_value,
        credited_amount: 0,
        ...summary,
        transaction_reference: null,
      };
    }

    const expectedPaise = toPaise(payment.actual_payment_amount);
    if (gwPayment.order_id && gwPayment.order_id !== input.razorpay_order_id) {
      await RideWalletRepository.updateRechargePaymentStatus(input.razorpay_order_id, {
        payment_status: 'FAILED',
        wallet_credit_status: 'FAILED',
        gateway_payment_id: input.razorpay_payment_id,
        failure_reason: 'Gateway order_id mismatch',
        gateway_payload: gwPayment,
      });
      throw { statusCode: 400, message: 'Payment order mismatch detected' };
    }

    if (Number(gwPayment.amount) !== expectedPaise || gwPayment.currency !== (payment.currency || 'INR')) {
      await RideWalletRepository.updateRechargePaymentStatus(input.razorpay_order_id, {
        payment_status: 'FAILED',
        wallet_credit_status: 'FAILED',
        gateway_payment_id: input.razorpay_payment_id,
        failure_reason: `Amount/currency mismatch (expected ${expectedPaise} INR, got ${gwPayment.amount} ${gwPayment.currency})`,
        gateway_payload: gwPayment,
      });
      throw { statusCode: 400, message: 'Payment amount does not match recharge plan' };
    }

    if (gwPayment.status === 'authorized') {
      try {
        gwPayment = await razorpay.payments.capture(
          input.razorpay_payment_id,
          expectedPaise,
          payment.currency || 'INR'
        );
      } catch (capErr: any) {
        logger.warn(`Auto-capture check failed for ${input.razorpay_payment_id}: ${capErr?.message}`);
      }
    }

    if (gwPayment.status === 'failed' || gwPayment.status === 'refunded') {
      await RideWalletRepository.updateRechargePaymentStatus(input.razorpay_order_id, {
        payment_status: 'FAILED',
        wallet_credit_status: 'FAILED',
        gateway_payment_id: input.razorpay_payment_id,
        gateway_signature: input.razorpay_signature,
        gateway_signature_verified: true,
        failure_reason: gwPayment.error_description || `Gateway payment ${gwPayment.status}`,
        gateway_payload: gwPayment,
      });
      throw {
        statusCode: 400,
        message: gwPayment.error_description || 'Payment failed at gateway',
      };
    }

    if (gwPayment.status !== 'captured') {
      await RideWalletRepository.updateRechargePaymentStatus(input.razorpay_order_id, {
        payment_status: 'PENDING',
        gateway_payment_id: input.razorpay_payment_id,
        gateway_signature: input.razorpay_signature,
        gateway_signature_verified: true,
        gateway_payload: gwPayment,
      });
      const summary = await RideWalletRepository.getWalletSummary(driverId);
      return {
        payment_status: 'PENDING',
        wallet_credit_status: 'PENDING',
        actual_payment_amount: payment.actual_payment_amount,
        ride_value: payment.ride_value,
        credited_amount: 0,
        ...summary,
        transaction_reference: null,
      };
    }

    return await this._finalizeCreditAndNotify(
      input.razorpay_order_id,
      input.razorpay_payment_id,
      input.razorpay_signature,
      true,
      gwPayment,
      'VERIFY_API',
      cfg
    );
  },

  async getRechargeStatus(driverId: string, orderId: string) {
    const payment = await RideWalletRepository.findPaymentByOrderId(orderId);
    if (!payment) {
      throw { statusCode: 404, message: 'Recharge order not found' };
    }
    if (payment.driver_id !== driverId) {
      throw { statusCode: 403, message: 'Unauthorized access to recharge status' };
    }

    const cfg = await RideWalletRepository.getConfig();

    // Opportunistic server-side reconciliation for pending/created orders
    if (
      payment.wallet_credit_status !== 'CREDITED' &&
      (payment.payment_status === 'CREATED' || payment.payment_status === 'PENDING')
    ) {
      try {
        const razorpay = createRazorpayInstance();
        const orderPayments = await razorpay.orders.fetchPayments(orderId);
        const items: any[] = orderPayments?.items || [];
        const expectedPaise = toPaise(payment.actual_payment_amount);
        const captured = items.find(
          (p) => p.status === 'captured' && Number(p.amount) === expectedPaise
        );

        if (captured) {
          return await this._finalizeCreditAndNotify(
            orderId,
            captured.id,
            null,
            payment.gateway_signature_verified,
            captured,
            'STATUS_POLL_RECONCILE',
            cfg
          );
        }

        const pending = items.find((p) => p.status === 'authorized' || p.status === 'created');
        if (pending) {
          await RideWalletRepository.updateRechargePaymentStatus(orderId, {
            payment_status: 'PENDING',
            gateway_payment_id: pending.id,
            gateway_payload: pending,
          });
        } else if (items.length > 0 && items.every((p) => p.status === 'failed')) {
          await RideWalletRepository.updateRechargePaymentStatus(orderId, {
            payment_status: 'FAILED',
            wallet_credit_status: 'FAILED',
            gateway_payment_id: items[0].id,
            failure_reason: items[0].error_description || 'Payment failed',
            gateway_payload: items[0],
          });
        }
      } catch (err: any) {
        logger.debug(`Status reconcile check skipped for ${orderId}: ${err?.message}`);
      }
    }

    const freshPayment = (await RideWalletRepository.findPaymentByOrderId(orderId)) || payment;
    const summary = await RideWalletRepository.getWalletSummary(driverId);
    const txList =
      freshPayment.wallet_credit_status === 'CREDITED'
        ? await RideWalletRepository.getTransactions(driverId, { limit: 1, source: 'RECHARGE' })
        : { transactions: [] };
    const matchingTx = txList.transactions.find((t) => t.recharge_payment_id === freshPayment.id);

    return {
      payment_status: freshPayment.payment_status,
      wallet_credit_status: freshPayment.wallet_credit_status,
      actual_payment_amount: freshPayment.actual_payment_amount,
      ride_value: freshPayment.ride_value,
      credited_amount:
        freshPayment.wallet_credit_status === 'CREDITED' ? freshPayment.ride_value : 0,
      ...summary,
      transaction_reference: matchingTx?.transaction_reference || null,
    };
  },

  async handleRazorpayWebhook(eventId: string, eventType: string, payload: any) {
    const paymentEntity = payload?.payment?.entity;
    const orderEntity = payload?.order?.entity;
    const orderId: string | undefined = paymentEntity?.order_id || orderEntity?.id;

    if (!orderId) {
      return { handledByRideWallet: false };
    }

    const paymentRecord = await RideWalletRepository.findPaymentByOrderId(orderId);
    if (!paymentRecord) {
      return { handledByRideWallet: false };
    }

    const isNew = await RideWalletRepository.recordWebhookEventIfNew({
      eventId,
      eventType,
      orderId,
      paymentId: paymentEntity?.id || null,
      payload,
    });

    if (!isNew) {
      logger.info(`Ride wallet webhook event ${eventId} already processed, skipping`);
      return { handledByRideWallet: true, success: true, skipped: true };
    }

    const cfg = await RideWalletRepository.getConfig();

    switch (eventType) {
      case 'payment.captured':
      case 'order.paid': {
        let gwPayment = paymentEntity;
        if (!gwPayment && orderId) {
          try {
            const razorpay = createRazorpayInstance();
            const fetched = await razorpay.orders.fetchPayments(orderId);
            gwPayment = (fetched?.items || []).find((p: any) => p.status === 'captured');
          } catch (err: any) {
            logger.warn(`Webhook order payment lookup failed for ${orderId}: ${err?.message}`);
          }
        }

        if (!gwPayment?.id) {
          return { handledByRideWallet: true, success: false, reason: 'Missing payment entity' };
        }

        const expectedPaise = toPaise(paymentRecord.actual_payment_amount);
        if (Number(gwPayment.amount) !== expectedPaise) {
          logger.error(
            `Webhook amount mismatch for order ${orderId}: expected ${expectedPaise}, got ${gwPayment.amount}`
          );
          await RideWalletRepository.updateRechargePaymentStatus(orderId, {
            payment_status: 'FAILED',
            wallet_credit_status: 'FAILED',
            gateway_payment_id: gwPayment.id,
            failure_reason: 'Webhook payment amount mismatch',
            gateway_payload: payload,
          });
          return { handledByRideWallet: true, success: false, reason: 'Amount mismatch' };
        }

        await this._finalizeCreditAndNotify(
          orderId,
          gwPayment.id,
          null,
          true,
          gwPayment,
          `WEBHOOK:${eventType}`,
          cfg
        );
        return { handledByRideWallet: true, success: true };
      }

      case 'payment.authorized': {
        await RideWalletRepository.updateRechargePaymentStatus(orderId, {
          payment_status: 'PENDING',
          gateway_payment_id: paymentEntity?.id || null,
          gateway_payload: paymentEntity || payload,
        });
        return { handledByRideWallet: true, success: true };
      }

      case 'payment.failed': {
        await RideWalletRepository.updateRechargePaymentStatus(orderId, {
          payment_status: 'FAILED',
          wallet_credit_status: 'FAILED',
          gateway_payment_id: paymentEntity?.id || null,
          failure_reason: paymentEntity?.error_description || 'Payment failed',
          gateway_payload: paymentEntity || payload,
        });
        return { handledByRideWallet: true, success: true };
      }

      default:
        return { handledByRideWallet: true, success: true, ignoredEvent: eventType };
    }
  },

  async _finalizeCreditAndNotify(
    orderId: string,
    gatewayPaymentId: string,
    gatewaySignature: string | null,
    signatureVerified: boolean,
    gatewayPayload: any,
    verificationSource: string,
    cfg: RideWalletConfig
  ) {
    const result = await RideWalletRepository.creditWalletForRechargePayment({
      orderId,
      gatewayPaymentId,
      gatewaySignature,
      signatureVerified,
      gatewayPayload,
      verificationSource,
    });

    const summary = buildSummaryPayload(result.wallet, cfg);
    const bonusValue = roundCurrency(result.payment.bonus_ride_value || 0);
    const totalCreditedNow = roundCurrency(result.payment.ride_value + bonusValue);

    if (!result.alreadyCredited) {
      safeEmitWalletUpdate(result.payment.driver_id, 'WALLET_CREDITED', {
        ...summary,
        credited_amount: totalCreditedNow,
        bonus_ride_value: bonusValue,
        promo_code: result.payment.promo_code || null,
        actual_payment_amount: result.payment.actual_payment_amount,
        transaction_reference: result.transaction?.transaction_reference || null,
      });

      try {
        const driverRes = await query(`SELECT fcm_token FROM drivers WHERE id = $1 LIMIT 1`, [
          result.payment.driver_id,
        ]);
        const fcmToken = driverRes.rows[0]?.fcm_token;
        if (fcmToken) {
          const bonusSuffix =
            bonusValue > 0 ? ` (includes ₹${bonusValue.toLocaleString('en-IN')} promo bonus)` : '';
          await DriverNotifications.rideWalletTransaction(
            fcmToken,
            `Recharge Successful: ₹${totalCreditedNow.toLocaleString('en-IN')} Credited`,
            `Paid ₹${result.payment.actual_payment_amount.toLocaleString('en-IN')} and received ₹${totalCreditedNow.toLocaleString('en-IN')} ride value${bonusSuffix}. Available balance: ₹${summary.available_balance.toLocaleString('en-IN')}.`,
            {
              transaction_reference: result.transaction?.transaction_reference || '',
              available_balance: String(summary.available_balance),
            }
          );
        }
      } catch (err: any) {
        logger.debug(`Push notification skipped after recharge credit: ${err?.message}`);
      }
    }

    return {
      payment_status: 'PAID',
      wallet_credit_status: 'CREDITED',
      actual_payment_amount: result.payment.actual_payment_amount,
      ride_value: result.payment.ride_value,
      bonus_ride_value: bonusValue,
      promo_code: result.payment.promo_code || null,
      credited_amount: totalCreditedNow,
      ...summary,
      transaction_reference: result.transaction?.transaction_reference || null,
    };
  },

  /**
   * Internal completed-ride settlement deduction.
   * Only runs after backend confirms trip_status === 'COMPLETED'.
   */
  async deductForCompletedRide(params: {
    ride_id: string;
    driver_id?: string;
    idempotency_key?: string;
    tripRecord?: any;
  }) {
    let trip = params.tripRecord;
    if (!trip) {
      const tripRes = await query(`SELECT * FROM trips WHERE trip_id = $1 LIMIT 1`, [params.ride_id]);
      trip = tripRes.rows[0];
    }

    if (!trip) {
      throw { statusCode: 404, message: `Trip ${params.ride_id} not found` };
    }

    if (trip.trip_status !== 'COMPLETED') {
      throw {
        statusCode: 400,
        message: `Wallet deduction allowed only after ride completion (current status: ${trip.trip_status})`,
      };
    }

    const driverId = params.driver_id || trip.driver_id;
    if (!driverId) {
      throw { statusCode: 400, message: 'No driver assigned to completed trip' };
    }
    if (trip.driver_id && trip.driver_id !== driverId) {
      throw { statusCode: 403, message: 'Driver ID does not match completed trip' };
    }

    const cfg = await RideWalletRepository.getConfig();
    const requestedCharge = this.calculateApplicableRideCharge(trip, cfg);

    const tripLabel = trip.trip_code || `TRP-${String(trip.trip_id || params.ride_id).slice(0, 6).toUpperCase()}`;
    const res = await RideWalletRepository.deductWalletForCompletedRide({
      driverId,
      rideId: params.ride_id,
      requestedCharge,
      idempotencyKey: params.idempotency_key || `ride_deduction_${params.ride_id}`,
      description: `Ride charge deducted for completed ride ${tripLabel}`,
      metadata: {
        trip_code: tripLabel,
        total_fare: roundCurrency(trip.total_fare || 0),
        deduction_mode: cfg.deduction_mode,
        commission_percentage: cfg.commission_percentage,
      },
    });

    const summary = buildSummaryPayload(res.wallet, cfg);

    if (!res.alreadyDeducted && res.deductedAmount > 0) {
      safeEmitWalletUpdate(driverId, 'WALLET_DEDUCTED', {
        ...summary,
        deducted_amount: res.deductedAmount,
        ride_id: params.ride_id,
        transaction_reference: res.transaction?.transaction_reference || null,
      });

      try {
        const driverRes = await query(`SELECT fcm_token FROM drivers WHERE id = $1 LIMIT 1`, [
          driverId,
        ]);
        const fcmToken = driverRes.rows[0]?.fcm_token;
        if (fcmToken) {
          if (summary.available_balance <= cfg.low_balance_threshold) {
            await DriverNotifications.lowRideWalletBalance(
              fcmToken,
              String(summary.available_balance),
              String(res.deductedAmount)
            );
          } else {
            await DriverNotifications.rideWalletTransaction(
              fcmToken,
              'Ride Wallet Deducted',
              `₹${res.deductedAmount.toFixed(2)} deducted for completed ride ${tripLabel}. Remaining ride balance: ₹${summary.available_balance.toLocaleString('en-IN')}.`,
              {
                ride_id: params.ride_id,
                available_balance: String(summary.available_balance),
              }
            );
          }
        }
      } catch (err: any) {
        logger.debug(`Push notification skipped after ride deduction: ${err?.message}`);
      }
    }

    return {
      already_deducted: res.alreadyDeducted,
      requested_charge: res.requestedCharge,
      deducted_amount: res.deductedAmount,
      shortfall_amount: res.shortfallAmount,
      ...summary,
      transaction_reference: res.transaction?.transaction_reference || null,
    };
  },

  async adminAdjustBalance(params: {
    driver_id: string;
    adjustment_type: 'CREDIT' | 'DEBIT';
    amount: number;
    reason: string;
    admin_id?: string;
    idempotency_key?: string;
  }) {
    const cfg = await RideWalletRepository.getConfig();
    const res = await RideWalletRepository.applyAdminAdjustment({
      driverId: params.driver_id,
      adjustmentType: params.adjustment_type,
      amount: params.amount,
      reason: params.reason,
      adminId: params.admin_id,
      idempotencyKey: params.idempotency_key,
    });

    const summary = buildSummaryPayload(res.wallet, cfg);
    if (!res.alreadyProcessed) {
      safeEmitWalletUpdate(params.driver_id, 'WALLET_UPDATED', {
        ...summary,
        transaction_reference: res.transaction.transaction_reference,
      });
    }

    return {
      already_processed: res.alreadyProcessed,
      transaction: res.transaction,
      ...summary,
    };
  },
};
