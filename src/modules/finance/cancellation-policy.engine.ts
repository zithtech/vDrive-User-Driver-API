/**
 * Pure cancellation-fee evaluation: no I/O, so every rule is unit-tested.
 * Money is integer paise.
 */
import {
  CancellationDecision,
  CancellationPolicyRules,
  CancellationStage,
  CancelledBy,
  PartyType,
} from './finance.model';

const BEFORE_ACCEPT = ['REQUESTED', 'ASSIGNED'];
const AFTER_ACCEPT = ['ACCEPTED', 'ARRIVING'];
const AFTER_ARRIVAL = ['ARRIVED', 'VERIFICATION_PENDING'];

/** Stage from the trip status at the moment of cancelling. Anything after pickup is MID_TRIP. */
export function stageFromStatus(status: string): CancellationStage {
  if (BEFORE_ACCEPT.includes(status)) return 'BEFORE_ACCEPT';
  if (AFTER_ACCEPT.includes(status)) return 'AFTER_ACCEPT';
  if (AFTER_ARRIVAL.includes(status)) return 'AFTER_ARRIVAL';
  return 'MID_TRIP';
}

export interface CancellationInput {
  /** trips.trip_status before the cancel was applied. */
  previousStatus: string;
  cancelledBy: CancelledBy;
  cancelReason: string | null;
  hasDriver: boolean;
  /** trips.assigned_at (driver accepted). Used for the customer free-cancellation window. */
  acceptedAt?: Date | string | null;
  cancelledAt?: Date;
}

export interface CancellationEvaluation {
  stage: CancellationStage;
  feeParty: PartyType | 'NONE';
  /** Fee to charge (0 when decision is NO_FEE). */
  feePaise: number;
  decision: CancellationDecision;
  /** Part of a customer fee credited to the driver's main wallet. */
  driverCompensationPaise: number;
  /** Why: stored as ride_cancellations.evaluation for the admin screen. */
  rule: string;
  /** Fee the stage would carry before reason exemptions, for review screens. */
  stageFeePaise: number;
  secondsSinceAccept: number | null;
}

const safePaise = (v: unknown) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
};

const listHas = (list: unknown, value: string | null) =>
  !!value && Array.isArray(list) && list.includes(value);

export function evaluateCancellation(
  input: CancellationInput,
  rules: CancellationPolicyRules
): CancellationEvaluation {
  const stage = stageFromStatus(input.previousStatus);
  const now = input.cancelledAt ? input.cancelledAt.getTime() : Date.now();
  const acceptedMs = input.acceptedAt ? new Date(input.acceptedAt).getTime() : NaN;
  const secondsSinceAccept = Number.isFinite(acceptedMs)
    ? Math.max(0, Math.floor((now - acceptedMs) / 1000))
    : null;

  const base = { stage, secondsSinceAccept, driverCompensationPaise: 0 };
  const noFee = (
    feeParty: PartyType | 'NONE',
    rule: string,
    stageFeePaise = 0
  ): CancellationEvaluation => ({
    ...base,
    feeParty,
    feePaise: 0,
    decision: 'NO_FEE',
    rule,
    stageFeePaise,
  });

  // Admin and system cancellations never charge anyone.
  if (input.cancelledBy === 'ADMIN' || input.cancelledBy === 'SYSTEM') {
    return noFee('NONE', `${input.cancelledBy.toLowerCase()}_cancellation`);
  }

  const party: PartyType = input.cancelledBy === 'USER' ? 'CUSTOMER' : 'DRIVER';
  const side = party === 'CUSTOMER' ? rules.customer : rules.driver;
  const key = party === 'CUSTOMER' ? 'customer' : 'driver';

  // No driver was ever attached: nobody was inconvenienced.
  if (!input.hasDriver) return noFee(party, 'no_driver_assigned');

  // Mid-trip: never automatic. Admin sets the amount when reviewing.
  if (stage === 'MID_TRIP') {
    if (side?.mid_trip === 'NO_FEE') return noFee(party, 'mid_trip_no_fee');
    return {
      ...base,
      feeParty: party,
      feePaise: 0,
      decision: 'NEEDS_REVIEW',
      rule: 'mid_trip_review',
      stageFeePaise: 0,
    };
  }

  const stageFeePaise = safePaise(side?.fees_paise?.[stage]);

  if (listHas(rules.penalty_free_reasons?.[key], input.cancelReason)) {
    return noFee(party, 'penalty_free_reason', stageFeePaise);
  }

  // Customer free window after the driver accepts.
  if (
    party === 'CUSTOMER' &&
    stage === 'AFTER_ACCEPT' &&
    secondsSinceAccept !== null &&
    secondsSinceAccept <= safePaise(rules.customer?.free_window_seconds)
  ) {
    return noFee(party, 'free_window', stageFeePaise);
  }

  if (stageFeePaise === 0) return noFee(party, 'stage_free', 0);

  const needsReview =
    listHas(rules.review_required_reasons?.[key], input.cancelReason) ||
    rules.auto_approve !== true;

  let driverCompensationPaise = 0;
  const comp = rules.driver_compensation;
  if (
    party === 'CUSTOMER' &&
    comp?.enabled &&
    Array.isArray(comp.stages) &&
    comp.stages.includes(stage)
  ) {
    const percent = Math.min(100, Math.max(0, Number(comp.percent) || 0));
    driverCompensationPaise = Math.floor((stageFeePaise * percent) / 100);
  }

  return {
    ...base,
    feeParty: party,
    feePaise: stageFeePaise,
    decision: needsReview ? 'NEEDS_REVIEW' : 'AUTO_APPROVED',
    driverCompensationPaise,
    rule: needsReview ? 'review_required' : 'stage_fee',
    stageFeePaise,
  };
}
