// src/modules/ride-wallet/ride-wallet.model.ts

export type WalletTransactionType = 'CREDIT' | 'DEBIT' | 'ADJUSTMENT';
export type WalletTransactionSource =
  | 'RECHARGE'
  | 'COMPLETED_RIDE'
  | 'ADMIN_ADJUSTMENT'
  | 'REFERRAL_REWARD'
  | 'PROMO_BONUS';
export type WalletTransactionStatus = 'PENDING' | 'COMPLETED' | 'FAILED';

export type RechargePaymentStatus = 'CREATED' | 'PENDING' | 'PAID' | 'FAILED' | 'CANCELLED';
export type WalletCreditStatus = 'PENDING' | 'CREDITED' | 'FAILED';
export type RideDeductionMode = 'PERCENTAGE' | 'FLAT' | 'PLATFORM_FEE' | 'TOTAL_FARE';

export interface RideRechargePlan {
  id: number;
  plan_name: string;
  description?: string | null;
  recharge_amount: number;
  ride_value: number;
  conversion_multiplier: number;
  is_active: boolean;
  display_order: number;
  created_at?: string | Date;
  updated_at?: string | Date;
}

export interface DriverRideWallet {
  id: string;
  driver_id: string;
  available_balance: number;
  total_credited: number;
  total_deducted: number;
  last_recharge_at: string | Date | null;
  created_at?: string | Date;
  updated_at?: string | Date;
}

export interface RideWalletConfig {
  low_balance_threshold: number;
  min_required_balance: number;
  default_conversion_multiplier: number;
  deduction_mode: RideDeductionMode;
  commission_percentage: number;
  flat_ride_charge: number;
  min_ride_charge: number;
  max_ride_charge: number | null;
  use_trip_platform_fee: boolean;
}

export interface RideWalletSummary {
  available_balance: number;
  total_credited: number;
  total_deducted: number;
  low_balance_threshold: number;
  min_required_balance: number;
  last_recharge_at: string | null;
}

export interface RideRechargePayment {
  id: string;
  driver_id: string;
  recharge_plan_id: number;
  actual_payment_amount: number;
  ride_value: number;
  conversion_multiplier: number;
  currency: string;
  payment_gateway: string;
  gateway_order_id: string;
  gateway_payment_id: string | null;
  gateway_signature: string | null;
  gateway_signature_verified: boolean;
  payment_status: RechargePaymentStatus;
  wallet_credit_status: WalletCreditStatus;
  idempotency_key: string | null;
  applied_promo_id?: number | null;
  promo_code?: string | null;
  bonus_ride_value?: number;
  failure_reason: string | null;
  gateway_payload?: any;
  credited_at: string | Date | null;
  created_at?: string | Date;
  updated_at?: string | Date;
}

export interface RideWalletTransaction {
  id: string;
  driver_id: string;
  wallet_id: string;
  transaction_reference: string;
  transaction_type: WalletTransactionType;
  source: WalletTransactionSource;
  amount: number;
  actual_payment_amount: number | null;
  balance_before: number;
  balance_after: number;
  payment_reference: string | null;
  recharge_payment_id: string | null;
  ride_id: string | null;
  status: WalletTransactionStatus;
  description: string;
  idempotency_key: string | null;
  metadata?: any;
  created_at: string | Date;
}

export const DEFAULT_RIDE_WALLET_CONFIG: RideWalletConfig = {
  low_balance_threshold: 100,
  min_required_balance: 1,
  default_conversion_multiplier: 10,
  deduction_mode: 'PERCENTAGE',
  commission_percentage: 10,
  flat_ride_charge: 0,
  min_ride_charge: 0,
  max_ride_charge: null,
  use_trip_platform_fee: false,
};

/**
 * Converts a decimal INR value to integer minor units (paise) to avoid floating-point drift.
 */
export function toPaise(amount: number | string | null | undefined): number {
  const num = Number(amount ?? 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100);
}

/**
 * Converts integer paise back to fixed 2-decimal INR numeric value.
 */
export function fromPaise(paise: number): number {
  if (!Number.isFinite(paise)) return 0;
  return Math.round(paise) / 100;
}

export function roundCurrency(amount: number | string | null | undefined): number {
  return fromPaise(toPaise(amount));
}
