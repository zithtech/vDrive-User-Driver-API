import axios from 'axios';
import config from '../../config';
import { logger } from '../../shared/logger';
import { RideType } from '../../enums/trip.enums';

/** Estimate snapshot from the admin pricing engine (POST /api/pricing/estimate). Money in paise. */
export interface TimeBasedEstimate {
  model: 'time_based';
  pricing_config_id: string;
  pricing_version: number;
  currency: string;
  rates: {
    hourly_rate_paise: number;
    per_minute_rate_paise: number;
    pickup_rate_paise_per_min: number;
    day_halt_enabled: boolean;
    day_halt_amount_paise: number;
  };
  route: { distance_m: number; duration_s: number; source: string; round_trip: boolean };
  pickup: { included: boolean; distance_m: number; duration_s: number; source: string | null };
  breakdown: { pickup_fare_paise: number; ride_fare_paise: number; day_halt_fare_paise: number; total_fare_paise: number };
  taxes: { tax_name: string; percentage: number; amount_paise: number }[];
  total_with_tax_paise: number;
  note: string;
  generated_at: string;
}

export interface EstimateTripInput {
  ride_type?: string | null;
  distance_km?: number | null;
  trip_duration_minutes?: number | null;
  package_hours?: number | null;
  pickup_lat?: number | string | null;
  pickup_lng?: number | string | null;
  drop_lat?: number | string | null;
  drop_lng?: number | string | null;
  driver_lat?: number | string | null;
  driver_lng?: number | string | null;
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};

const pair = (latKey: string, lngKey: string, lat: unknown, lng: unknown) => {
  const a = num(lat);
  const b = num(lng);
  return a !== undefined && b !== undefined ? { [latKey]: a, [lngKey]: b } : {};
};

export const TimeBasedPricingClient = {
  /**
   * Asks the admin pricing engine for a time-based estimate.
   *  - returns the estimate when a time-based version is live,
   *  - returns null when the old pricing is live (admin answers 409),
   *  - returns null and logs if the admin service can't be reached, so booking keeps working as
   *    it does today rather than failing every ride.
   */
  async estimate(trip: EstimateTripInput): Promise<TimeBasedEstimate | null> {
    const rideType = trip.ride_type ?? RideType.ONE_WAY;
    const roundTrip = rideType === RideType.ROUND_TRIP || rideType === RideType.OUTSTATION_ROUND_TRIP;
    const outstation = rideType === RideType.OUTSTATION_ONE_WAY || rideType === RideType.OUTSTATION_ROUND_TRIP;

    const body = {
      ...(num(trip.distance_km) !== undefined && { distance_km: num(trip.distance_km) }),
      ...(num(trip.trip_duration_minutes) ? { duration_min: num(trip.trip_duration_minutes) } : {}),
      trip_type: roundTrip ? 'round_trip' : 'one_way',
      is_outstation: outstation,
      days: outstation && trip.package_hours ? Math.max(1, Math.ceil(trip.package_hours / 24)) : 1,
      ...pair('pickup_lat', 'pickup_lng', trip.pickup_lat, trip.pickup_lng),
      ...pair('drop_lat', 'drop_lng', trip.drop_lat, trip.drop_lng),
      ...pair('driver_lat', 'driver_lng', trip.driver_lat, trip.driver_lng),
    };

    try {
      const res = await axios.post(`${config.adminApiUrl}/api/pricing/estimate`, body, {
        timeout: 8000,
        headers: { 'Content-Type': 'application/json', 'x-internal-service-key': config.internalServiceApiKey },
        validateStatus: (s) => s === 200 || s === 409,
      });
      if (res.status === 409) return null;
      return (res.data as any)?.data ?? null;
    } catch (err: any) {
      logger.error(`❌ Time-based estimate unavailable, falling back to app-sent fare: ${err.message}`);
      return null;
    }
  },
};

/** One routed leg (driver → pickup). Null if the admin service can't be reached. */
export const routeLeg = async (
  from: { lat: number; lng: number },
  to: { lat: number; lng: number }
): Promise<{ distance_m: number; duration_s: number; source: string } | null> => {
  try {
    const res = await axios.post(
      `${config.adminApiUrl}/api/pricing/route`,
      { from_lat: from.lat, from_lng: from.lng, to_lat: to.lat, to_lng: to.lng },
      { timeout: 8000, headers: { 'Content-Type': 'application/json', 'x-internal-service-key': config.internalServiceApiKey } }
    );
    return (res.data as any)?.data ?? null;
  } catch (err: any) {
    logger.error(`❌ Pickup route unavailable: ${err.message}`);
    return null;
  }
};

export const paiseToRupees = (paise: number) => Math.round(paise) / 100;
