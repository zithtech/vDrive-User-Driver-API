/**
 * Time-based fare formula, applied to a trip's LOCKED rates (copied from its pricing version
 * at booking), so admin changes never affect a ride in progress.
 *
 * Must stay identical to vdrive-admin-BE src/modules/ride-pricing/ridePricing.engine.ts
 * (same examples are tested in both repos).
 *
 *  ride      = active seconds × hourly / 3600 (exact per second; normal waiting included, halts excluded)
 *  pickup    = locked estimated pickup allowance
 *  day halts = Σ fixed amount of each approved, chargeable halt
 *  payable   = pickup + ride + halts + tax − discount + tip
 * Money is integer paise; each part is rounded once and the total is the sum of the parts.
 */

export interface LockedRates {
  hourly_rate_paise: number;
  pickup_rate_paise_per_min: number;
  day_halt_enabled: boolean;
  day_halt_amount_paise: number;
}

export interface FinalFareInput {
  pickup_fare_paise: number;
  ride_seconds: number;
  halt_amounts_paise: number[];
  tax_percentages: number[];
  discount_paise: number;
  /** Customer tip (e.g. added while searching for a driver). Paid on top; never discounted or taxed. */
  tip_paise?: number;
}

export interface FinalFare {
  pickup_fare_paise: number;
  ride_fare_paise: number;
  day_halt_fare_paise: number;
  subtotal_paise: number;
  tax_paise: number;
  total_fare_paise: number; // subtotal + tax, before discount
  discount_paise: number;
  tip_paise: number;
  payable_paise: number;
}

const whole = (name: string, v: number) => {
  if (!Number.isInteger(v) || v < 0) throw { statusCode: 400, message: `${name} must be a non-negative whole number` };
};

export const rideFarePaise = (rideSeconds: number, hourlyRatePaise: number) => {
  whole('ride_seconds', rideSeconds);
  return Math.round((rideSeconds * hourlyRatePaise) / 3600);
};

export const calculateFinalFare = (input: FinalFareInput, rates: LockedRates): FinalFare => {
  whole('pickup_fare_paise', input.pickup_fare_paise);
  const ride = rideFarePaise(input.ride_seconds, rates.hourly_rate_paise);
  const halts = rates.day_halt_enabled ? input.halt_amounts_paise.reduce((s, a) => s + a, 0) : 0;
  const subtotal = input.pickup_fare_paise + ride + halts;
  const tax = input.tax_percentages.reduce((s, pct) => s + Math.round((subtotal * pct) / 100), 0);
  const total = subtotal + tax;
  const discount = Math.min(Math.max(0, Math.round(input.discount_paise)), total);
  const tip = Math.max(0, Math.round(input.tip_paise ?? 0));
  return {
    pickup_fare_paise: input.pickup_fare_paise,
    ride_fare_paise: ride,
    day_halt_fare_paise: halts,
    subtotal_paise: subtotal,
    tax_paise: tax,
    total_fare_paise: total,
    discount_paise: discount,
    tip_paise: tip,
    payable_paise: total - discount + tip,
  };
};

/** Seconds between two instants, never negative. */
export const secondsBetween = (from: Date | string | null | undefined, to: Date | string | null | undefined) => {
  if (!from || !to) return 0;
  return Math.max(0, Math.floor((new Date(to).getTime() - new Date(from).getTime()) / 1000));
};

/** Seconds of [from, to) not covered by any halt interval (open halts end at `to`). */
export const activeSeconds = (
  from: Date | string | null | undefined,
  to: Date | string,
  halts: { started_at: Date | string; resumed_at: Date | string | null }[]
) => {
  if (!from) return 0;
  const start = new Date(from).getTime();
  const end = new Date(to).getTime();
  if (end <= start) return 0;
  let paused = 0;
  for (const h of halts) {
    const hs = Math.max(start, new Date(h.started_at).getTime());
    const he = Math.min(end, h.resumed_at ? new Date(h.resumed_at).getTime() : end);
    if (he > hs) paused += he - hs;
  }
  return Math.max(0, Math.floor((end - start - paused) / 1000));
};
