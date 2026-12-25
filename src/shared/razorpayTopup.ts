import crypto from 'crypto';
import Razorpay from 'razorpay';
import { logger } from './logger';

/**
 * Server-side verification for cash-wallet top-ups (customer and driver).
 *
 * The amount credited always comes from Razorpay, never from the request body, and the
 * order must belong to the caller. Shape follows the ride-wallet recharge flow.
 */

export type TopupPurpose =
  | 'CUSTOMER_WALLET_TOPUP'
  | 'DRIVER_WALLET_TOPUP'
  /** Penalty payment, or a driver's penalty + top-up (see modules/finance/finance-payment.service). */;

export type TopupVerification =
  | { status: 'CAPTURED'; amountPaise: number; amountRupees: number; payment: any }
  | { status: 'PENDING' };

export class TopupError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function razorpayClient(): Razorpay {
  const key_id = process.env.RAZORPAY_KEY_ID || '';
  const key_secret = process.env.RAZORPAY_KEY_SECRET || '';
  if (!key_id || !key_secret) {
    throw new TopupError(500, 'Razorpay credentials are not configured on server');
  }
  return new Razorpay({ key_id, key_secret });
}

function signatureMatches(orderId: string, paymentId: string, signature: string): boolean {
  const secret = process.env.RAZORPAY_KEY_SECRET || '';
  const expected = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Creates a top-up order tagged with its owner, so verify can refuse someone else's order. */
export async function createTopupOrder(params: {
  ownerId: string;
  purpose: TopupPurpose;
  amountRupees: number;
  receiptPrefix: string;
}) {
  const amountPaise = Math.round(Number(params.amountRupees) * 100);
  if (!Number.isFinite(amountPaise) || amountPaise < 100) {
    throw new TopupError(400, 'Invalid amount: minimum top-up is ₹1');
  }
  return razorpayClient().orders.create({
    amount: amountPaise,
    currency: 'INR',
    receipt: `${params.receiptPrefix}_${params.ownerId.substring(0, 8)}_${Date.now()}`,
    notes: { owner_id: params.ownerId, purpose: params.purpose },
  });
}

/**
 * Checks signature, order ownership, and that the payment was captured for this order.
 * Returns PENDING when Razorpay has not captured it yet: the caller must not credit then.
 */
export async function verifyTopupPayment(params: {
  ownerId: string;
  purpose: TopupPurpose;
  orderId: string;
  paymentId: string;
  signature: string;
}): Promise<TopupVerification> {
  const { ownerId, purpose, orderId, paymentId, signature } = params;

  if (!orderId || !paymentId || !signature) {
    throw new TopupError(400, 'razorpay_order_id, razorpay_payment_id and razorpay_signature are required');
  }
  if (!signatureMatches(orderId, paymentId, signature)) {
    throw new TopupError(400, 'Invalid payment signature');
  }

  const razorpay = razorpayClient();

  const order: any = await razorpay.orders.fetch(orderId);
  const notes = order?.notes || {};
  // Orders created before notes were added carry none. The signature still proves the
  // payment belongs to this order, and the unique ledger index stops a second credit.
  if (notes.owner_id && String(notes.owner_id) !== String(ownerId)) {
    throw new TopupError(403, 'This payment belongs to a different account');
  }
  if (notes.purpose && notes.purpose !== purpose) {
    throw new TopupError(400, 'This payment is not a wallet top-up');
  }

  let payment: any = await razorpay.payments.fetch(paymentId);
  if (payment?.order_id !== orderId) {
    throw new TopupError(400, 'Payment order mismatch detected');
  }
  if (payment.currency !== 'INR' || Number(payment.amount) !== Number(order.amount)) {
    throw new TopupError(400, 'Payment amount does not match the order');
  }

  if (payment.status === 'authorized') {
    try {
      payment = await razorpay.payments.capture(paymentId, Number(order.amount), 'INR');
    } catch (err: any) {
      logger.warn(`Top-up capture failed for ${paymentId}: ${err?.message || err}`);
    }
  }

  if (payment.status === 'failed' || payment.status === 'refunded') {
    throw new TopupError(400, payment.error_description || `Payment ${payment.status} at gateway`);
  }
  if (payment.status !== 'captured') {
    return { status: 'PENDING' };
  }

  const amountPaise = Number(payment.amount);
  return { status: 'CAPTURED', amountPaise, amountRupees: amountPaise / 100, payment };
}

/** Postgres unique_violation: the top-up was already credited (retry or double tap). */
export const isDuplicateCredit = (err: any) => err?.code === '23505';
