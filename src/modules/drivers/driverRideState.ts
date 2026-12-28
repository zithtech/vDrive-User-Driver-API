/**
 * Driver ride state for the admin live map: AVAILABLE / ARRIVING_PICKUP / ON_RIDE.
 *
 * Stored on the live-location hash `driver_info:{driverId}` (fields ride_status, ride_id,
 * trip_status, ride_updated_at) so one HGETALL gives the admin map everything.
 *
 * Two paths keep it correct:
 *  1. applyTripStatus()  — fast path, called on every trip status change published to admin.
 *  2. reconcileRideStates() — every 30s, recomputes from Postgres for all online drivers.
 *     Catches status writes that bypass the fast path (scheduler raw SQL, admin backend, etc.).
 *
 * Only ONLINE drivers (in the `online_drivers` set) are tracked; offline cleanup deletes the hash.
 */
import { getRedisClient } from '../../shared/redis';
import { notifyAdmin } from '../../shared/eventBus';
import { query } from '../../shared/database';
import { logger } from '../../shared/logger';
import { TripStatus } from '../../enums/trip.enums';

export type RideStatus = 'AVAILABLE' | 'ARRIVING_PICKUP' | 'ON_RIDE';

/** Driver committed to a trip but has not picked the passenger up yet. */
const PRE_PICKUP = new Set<string>([
  TripStatus.ASSIGNED,
  TripStatus.ACCEPTED,
  TripStatus.ARRIVING,
  TripStatus.ARRIVED,
  TripStatus.VERIFICATION_PENDING,
]);

/** Passenger on board, or the driver is otherwise occupied by the trip (halts, waiting, return leg). */
const ON_RIDE = new Set<string>([
  TripStatus.LIVE,
  TripStatus.DESTINATION_REACHED,
  TripStatus.WAITING,
  TripStatus.DAY_HALT,
  TripStatus.RETURN_STARTED,
  TripStatus.RETURN_REACHED,
]);

export const ACTIVE_TRIP_STATUSES = [...PRE_PICKUP, ...ON_RIDE];

/** null = this trip status does not occupy the driver (REQUESTED, COMPLETED, CANCELLED, ...). */
export const rideStatusFor = (tripStatus: string | null | undefined): Exclude<RideStatus, 'AVAILABLE'> | null => {
  const s = String(tripStatus || '').toUpperCase();
  if (PRE_PICKUP.has(s)) return 'ARRIVING_PICKUP';
  if (ON_RIDE.has(s)) return 'ON_RIDE';
  return null;
};

/**
 * KEYS[1] driver_info:{id}  KEYS[2] online_drivers
 * ARGV 1 driverId, 2 mode ('set'|'release'), 3 rideStatus, 4 rideId, 5 tripStatus, 6 now
 *  set:     write the state.
 *  release: set AVAILABLE only if the driver's current ride is ARGV[4] (never clear a newer trip).
 * Returns 1 if the stored state changed, 0 otherwise (no-op, not online, or other trip).
 */
const APPLY_LUA = `
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 0 then return 0 end
local cur = redis.call('HMGET', KEYS[1], 'ride_status', 'ride_id', 'trip_status')
if ARGV[2] == 'release' then
  if cur[2] and cur[2] ~= ARGV[4] then return 0 end
  if cur[1] == 'AVAILABLE' then return 0 end
  redis.call('HSET', KEYS[1], 'ride_status', 'AVAILABLE', 'ride_updated_at', ARGV[6])
  redis.call('HDEL', KEYS[1], 'ride_id', 'trip_status')
  return 1
end
if cur[1] == ARGV[3] and cur[2] == ARGV[4] and cur[3] == ARGV[5] then return 0 end
redis.call('HSET', KEYS[1], 'ride_status', ARGV[3], 'ride_id', ARGV[4], 'trip_status', ARGV[5], 'ride_updated_at', ARGV[6])
return 1
`;

const write = async (
  driverId: string,
  mode: 'set' | 'release',
  rideStatus: RideStatus,
  rideId: string,
  tripStatus: string,
): Promise<boolean> => {
  const now = Date.now();
  const changed = await getRedisClient().eval(
    APPLY_LUA,
    2,
    `driver_info:${driverId}`,
    'online_drivers',
    driverId,
    mode,
    rideStatus,
    rideId,
    tripStatus,
    String(now),
  );
  if (Number(changed) === 1) {
    notifyAdmin('DRIVER_RIDE_STATUS_UPDATE', {
      driverId,
      rideStatus,
      rideId: rideStatus === 'AVAILABLE' ? null : rideId,
      tripStatus: rideStatus === 'AVAILABLE' ? null : tripStatus,
      timestamp: now,
    });
    return true;
  }
  return false;
};

/** Fast path: a trip changed status. Never throws (must not break the trip flow). */
export const applyTripStatus = async (tripId: string, tripStatus: string, driverId?: string | null): Promise<void> => {
  if (!driverId || !tripId) return;
  try {
    const rideStatus = rideStatusFor(tripStatus);
    if (rideStatus) {
      await write(String(driverId), 'set', rideStatus, String(tripId), String(tripStatus).toUpperCase());
    } else {
      await write(String(driverId), 'release', 'AVAILABLE', String(tripId), String(tripStatus).toUpperCase());
    }
  } catch (err) {
    logger.error(`[ride-state] Failed to apply ${tripStatus} for trip ${tripId} / driver ${driverId}:`, err);
  }
};

/**
 * Recompute ride state for every online driver from Postgres and fix any drift.
 * If a driver somehow has two active trips, the most recently updated one wins.
 */
export const reconcileRideStates = async (): Promise<{ checked: number; changed: number }> => {
  const redis = getRedisClient();
  const online: string[] = await redis.smembers('online_drivers');
  if (online.length === 0) return { checked: 0, changed: 0 };

  const { rows } = await query(
    `SELECT DISTINCT ON (driver_id) driver_id::text AS driver_id, trip_id::text AS trip_id, trip_status::text AS trip_status
       FROM trips
      WHERE trip_status::text = ANY($1::text[]) -- trip_status is an enum
        AND driver_id::text = ANY($2::text[])
      ORDER BY driver_id, updated_at DESC NULLS LAST`,
    [ACTIVE_TRIP_STATUSES, online],
  );
  const active = new Map<string, { tripId: string; tripStatus: string }>(
    rows.map((r: any) => [String(r.driver_id), { tripId: String(r.trip_id), tripStatus: String(r.trip_status) }]),
  );

  const pipe = redis.pipeline();
  online.forEach((id) => pipe.hmget(`driver_info:${id}`, 'ride_status', 'ride_id'));
  const current = (await pipe.exec()) || [];

  let changed = 0;
  for (let i = 0; i < online.length; i++) {
    const driverId = online[i];
    const [curStatus, curRide] = ((current[i]?.[1] as (string | null)[]) || []) as (string | null)[];
    const trip = active.get(driverId);

    if (trip) {
      const want = rideStatusFor(trip.tripStatus)!;
      if (curStatus !== want || curRide !== trip.tripId) {
        if (await write(driverId, 'set', want, trip.tripId, trip.tripStatus.toUpperCase())) changed++;
      }
    } else if (curStatus !== 'AVAILABLE') {
      // No active trip: release whatever ride is recorded (or initialise a fresh hash).
      if (await write(driverId, 'release', 'AVAILABLE', curRide || '', '')) changed++;
    }
  }
  if (changed > 0) logger.info(`[ride-state] Reconciled ${changed}/${online.length} online drivers`);
  return { checked: online.length, changed };
};
