/**
 * Finance core types. Values mirror the CHECK constraints in
 * database/migrations/20261224000004_finance_core.sql: change both together.
 * All money in this module is integer paise.
 */

export const CANCELLATION_STAGES = [
  'BEFORE_ACCEPT',
  'AFTER_ACCEPT',
  'AFTER_ARRIVAL',
  'MID_TRIP',
] as const;
export type CancellationStage = (typeof CANCELLATION_STAGES)[number];

export type CancelledBy = 'USER' | 'DRIVER' | 'ADMIN' | 'SYSTEM';
export type PartyType = 'CUSTOMER' | 'DRIVER';
export type CancellationDecision = 'NO_FEE' | 'AUTO_APPROVED' | 'NEEDS_REVIEW';

export const ENFORCEMENT_MODES = ['OFF', 'SHADOW', 'ENFORCE'] as const;
/** OFF: nothing recorded. SHADOW: fees recorded, nobody charged or blocked. ENFORCE: charge and block. */
export type EnforcementMode = (typeof ENFORCEMENT_MODES)[number];

export type PenaltyStatus =
  | 'PENDING_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'WAIVED'
  | 'PARTIALLY_PAID'
  | 'PAID'
  | 'REVERSED';

/** Statuses that block a booking (customer) or ride acceptance (driver). Review never blocks. */
export const BLOCKING_PENALTY_STATUSES: PenaltyStatus[] = ['APPROVED', 'PARTIALLY_PAID'];

/** Penalties are paid from the wallet only (top up first if it is short). */
export type SettlementSource = 'WALLET' | 'WAIVER' | 'REVERSAL';
export type CompensationStatus = 'NONE' | 'PENDING' | 'CREDITED' | 'CANCELLED';
export type RefundStatus = 'PENDING' | 'APPROVED' | 'CREDITED' | 'FAILED' | 'REJECTED';

/** Wallet ledger transaction types added for finance flows (top-ups keep their own types). */
export const WALLET_TXN = {
  CUSTOMER_REFUND_CREDIT: 'REFUND_CREDIT',
  CUSTOMER_PENALTY_PAYMENT: 'PENALTY_PAYMENT',
  DRIVER_PENALTY_DEDUCTION: 'PENALTY_DEDUCTION',
  DRIVER_PENALTY_REVERSAL: 'PENALTY_REVERSAL',
  DRIVER_CANCELLATION_COMPENSATION: 'CANCELLATION_COMPENSATION',
} as const;

/** system_config key 'finance_config'. */
export interface FinanceConfig {
  enforcement_mode: EnforcementMode;
  /** Driver MAIN (cash) wallet minimum, checked before ride acceptance when enabled. */
  driver_min_balance_enabled: boolean;
  driver_min_wallet_balance_paise: number;
  /** Always false: a customer's first ride never needs a deposit. Kept for the settings screen. */
  customer_topup_required: boolean;
  admin_review_enabled: boolean;
}

export const DEFAULT_FINANCE_CONFIG: FinanceConfig = {
  enforcement_mode: 'SHADOW',
  driver_min_balance_enabled: false,
  driver_min_wallet_balance_paise: 20000,
  customer_topup_required: false,
  admin_review_enabled: true,
};

type FeesByStage = Partial<Record<Exclude<CancellationStage, 'MID_TRIP'>, number>>;

/** cancellation_policies.rules */
export interface CancellationPolicyRules {
  customer: { free_window_seconds: number; fees_paise: FeesByStage; mid_trip: 'REVIEW' | 'NO_FEE' };
  driver: { fees_paise: FeesByStage; mid_trip: 'REVIEW' | 'NO_FEE' };
  /**
   * Share of a customer's cancellation fee credited to the driver's MAIN wallet.
   * ON_APPROVAL: credited as soon as the penalty is approved, before the customer pays.
   */
  driver_compensation: {
    enabled: boolean;
    percent: number;
    stages: CancellationStage[];
    credit_timing: 'ON_APPROVAL' | 'ON_COLLECTION';
    /** true: the driver keeps the credit if the customer penalty is later waived or reversed. */
    keep_on_waiver: boolean;
  };
  penalty_free_reasons: { customer: string[]; driver: string[] };
  review_required_reasons: { customer: string[]; driver: string[] };
  auto_approve: boolean;
}

export interface CancellationPolicy {
  id: string;
  version: number;
  rules: CancellationPolicyRules;
  effective_from: string;
}

/** Rupees (number or NUMERIC string from pg) to integer paise, without float drift. */
export const toPaise = (rupees: number | string | null | undefined): number => {
  if (rupees === null || rupees === undefined || rupees === '') return 0;
  return Math.round(Number(rupees) * 100);
};

/** Integer paise to a rupee string for NUMERIC(12,2) columns. */
export const paiseToRupees = (paise: number): string => (paise / 100).toFixed(2);
