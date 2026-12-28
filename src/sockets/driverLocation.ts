/**
 * Driver live-location ingestion: the single path by which a driver's GPS reaches
 * Redis (`driver_locations` GEO index + `driver_info:{id}` hash) and the admin live map.
 *
 * Guarantees:
 *  - Identity: the driver is the one in the verified socket token. A payload driverId
 *    that differs is rejected. Unverified (fallback-auth) sockets are accepted only while
 *    LOCATION_REQUIRE_VERIFIED_SOCKET is not 'true', and are logged.
 *  - Validation: finite, in-range coordinates; (0,0) rejected; poor accuracy rejected.
 *  - Ordering: `fixTimestamp` (device GPS fix time) must not go backwards per driver.
 *    Compare-and-write is one atomic Lua script, so the two concurrent emits per fix
 *    (driver_location_update + updateDriverLocation) cannot race.
 *  - A re-sent fix (same fixTimestamp) is a heartbeat: refreshes last contact, no move.
 */
import { getRedisClient } from '../shared/redis';
import { notifyAdmin } from '../shared/eventBus';
import { logger } from '../shared/logger';

const REQUIRE_VERIFIED = String(process.env.LOCATION_REQUIRE_VERIFIED_SOCKET || 'false').toLowerCase() === 'true';
const MAX_ACCURACY_M = Number(process.env.LOCATION_MAX_ACCURACY_M) || 1000;
/** A fix stamped further than this in the future is a broken clock; it would block later fixes. */
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
/** Heartbeats closer together than this are the same fix arriving via both events: don't re-broadcast. */
const HEARTBEAT_NOTIFY_GAP_MS = 2_000;

export type LocationSource = 'tracker' | 'trip';

export type RejectReason =
  | 'NOT_DRIVER'
  | 'UNAUTHENTICATED'
  | 'DRIVER_MISMATCH'
  | 'INVALID_COORDS'
  | 'LOW_ACCURACY'
  | 'BAD_TIMESTAMP'
  | 'OUT_OF_ORDER'
  | 'SERVER_ERROR';

export interface LocationResult {
  ok: boolean;
  reason?: RejectReason;
  /** 'move' = new position, 'heartbeat' = same fix re-sent. */
  kind?: 'move' | 'heartbeat';
}

export interface RawLocation {
  driverId?: unknown;
  lat?: unknown;
  lng?: unknown;
  accuracy?: unknown;
  heading?: unknown;
  speed?: unknown;
  fixTimestamp?: unknown;
  address?: unknown;
}

const num = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : undefined;
};

const optNum = (v: unknown, min: number, max: number): number | undefined => {
  const n = num(v);
  return n !== undefined && n >= min && n <= max ? n : undefined;
};

/**
 * KEYS[1] driver_info:{id}   KEYS[2] driver_locations
 * ARGV: 1 driverId, 2 lat, 3 lng, 4 now, 5 fixTs|'' , 6 accuracy|'', 7 heading|'', 8 speed|'',
 *       9 address|'', 10 source
 * Returns {status, sameFix, prevLastUpdated}; status 0 = out of order, 1 = written.
 */
const INGEST_LUA = `
local prevFix = tonumber(redis.call('HGET', KEYS[1], 'fix_at'))
local prevSeen = tonumber(redis.call('HGET', KEYS[1], 'last_updated')) or 0
local fixTs = tonumber(ARGV[5])
if fixTs and prevFix and fixTs < prevFix then
  return {0, 0, prevSeen}
end
local sameFix = 0
if fixTs and prevFix and fixTs == prevFix then sameFix = 1 end
if sameFix == 0 then
  redis.call('GEOADD', KEYS[2], ARGV[3], ARGV[2], ARGV[1])
  redis.call('HSET', KEYS[1], 'lat', ARGV[2], 'lng', ARGV[3])
  if fixTs then redis.call('HSET', KEYS[1], 'fix_at', ARGV[5]) end
  if ARGV[6] ~= '' then redis.call('HSET', KEYS[1], 'accuracy', ARGV[6]) end
  if ARGV[7] ~= '' then redis.call('HSET', KEYS[1], 'heading', ARGV[7]) end
  if ARGV[8] ~= '' then redis.call('HSET', KEYS[1], 'speed', ARGV[8]) end
  if ARGV[9] ~= '' then redis.call('HSET', KEYS[1], 'address', ARGV[9]) end
end
redis.call('HSET', KEYS[1], 'last_updated', ARGV[4], 'gps_state', 'OK', 'source', ARGV[10])
return {1, sameFix, prevSeen}
`;

const warnedSockets = new WeakSet<object>();

/** Resolves which driver this socket may report for, or a rejection reason. */
const resolveDriver = (socket: any, payloadDriverId: unknown): { driverId?: string; reason?: RejectReason } => {
  if (socket.role !== 'DRIVER') return { reason: 'NOT_DRIVER' };

  const claimed = payloadDriverId === undefined || payloadDriverId === null ? undefined : String(payloadDriverId);
  const bound = socket.driverId ? String(socket.driverId) : undefined;

  if (!socket.authVerified) {
    if (REQUIRE_VERIFIED) return { reason: 'UNAUTHENTICATED' };
    if (!warnedSockets.has(socket)) {
      warnedSockets.add(socket);
      logger.warn(`[location] Unverified driver socket ${socket.id} (driver ${bound || claimed}) sending locations — token missing/expired`);
    }
  }

  const driverId = bound || claimed;
  if (!driverId) return { reason: 'UNAUTHENTICATED' };
  if (claimed && claimed !== driverId) return { reason: 'DRIVER_MISMATCH' };
  return { driverId };
};

/**
 * Validate and store one location fix, then broadcast it to the admin live map.
 * `driverIdOverride` is used by the trip path, where the driver is looked up from the trip.
 */
export const ingestDriverLocation = async (
  socket: any,
  raw: RawLocation,
  source: LocationSource,
  driverIdOverride?: string,
): Promise<LocationResult> => {
  const who = resolveDriver(socket, driverIdOverride ?? raw.driverId);
  if (!who.driverId) return reject(socket, who.reason || 'UNAUTHENTICATED', raw);
  const driverId = who.driverId;

  const lat = num(raw.lat);
  const lng = num(raw.lng);
  if (lat === undefined || lng === undefined || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) {
    return reject(socket, 'INVALID_COORDS', raw, driverId);
  }

  const accuracy = optNum(raw.accuracy, 0, 100_000);
  if (accuracy !== undefined && accuracy > MAX_ACCURACY_M) return reject(socket, 'LOW_ACCURACY', raw, driverId);

  const now = Date.now();
  const fixTs = num(raw.fixTimestamp);
  if (fixTs !== undefined && (fixTs <= 0 || fixTs > now + MAX_FUTURE_SKEW_MS)) {
    return reject(socket, 'BAD_TIMESTAMP', raw, driverId);
  }

  // Heading is undefined when stationary (-1 / NaN on some devices); speed in m/s.
  const heading = optNum(raw.heading, 0, 360);
  const speed = optNum(raw.speed, 0, 100);
  const address = typeof raw.address === 'string' ? raw.address.slice(0, 300) : '';

  try {
    const res = (await getRedisClient().eval(
      INGEST_LUA,
      2,
      `driver_info:${driverId}`,
      'driver_locations',
      driverId,
      String(lat),
      String(lng),
      String(now),
      fixTs !== undefined ? String(Math.round(fixTs)) : '',
      accuracy !== undefined ? String(accuracy) : '',
      heading !== undefined ? String(heading) : '',
      speed !== undefined ? String(speed) : '',
      address,
      source,
    )) as [number, number, number];

    const [status, sameFix, prevSeen] = res.map(Number);
    if (status === 0) return reject(socket, 'OUT_OF_ORDER', raw, driverId);

    const kind = sameFix === 1 ? 'heartbeat' : 'move';
    if (kind === 'move' || now - prevSeen >= HEARTBEAT_NOTIFY_GAP_MS) {
      notifyAdmin('DRIVER_LOCATION_UPDATE', {
        driverId,
        lat,
        lng,
        accuracy,
        heading,
        speed,
        address: address || undefined,
        fixTimestamp: fixTs,
        timestamp: now, // server receive time = "last update" for staleness
        kind,
        verified: Boolean(socket.authVerified),
      });
    }
    return { ok: true, kind };
  } catch (err) {
    logger.error(`[location] Failed to store location for driver ${driverId}:`, err);
    return { ok: false, reason: 'SERVER_ERROR' };
  }
};

/** Driver reports GPS is off / permission denied: keep last position, flag it as unavailable. */
export const markLocationUnavailable = async (socket: any, raw: { driverId?: unknown; reason?: unknown }): Promise<LocationResult> => {
  const who = resolveDriver(socket, raw?.driverId);
  if (!who.driverId) return reject(socket, who.reason || 'UNAUTHENTICATED', raw);
  const reason = ['PERMISSION_DENIED', 'GPS_DISABLED', 'TIMEOUT'].includes(String(raw?.reason)) ? String(raw?.reason) : 'UNKNOWN';
  try {
    await getRedisClient().hset(`driver_info:${who.driverId}`, 'gps_state', 'UNAVAILABLE', 'gps_reason', reason);
    notifyAdmin('DRIVER_LOCATION_UNAVAILABLE', { driverId: who.driverId, reason, timestamp: Date.now() });
    return { ok: true };
  } catch (err) {
    logger.error(`[location] Failed to mark location unavailable for driver ${who.driverId}:`, err);
    return { ok: false, reason: 'SERVER_ERROR' };
  }
};

const reject = (socket: any, reason: RejectReason, raw: unknown, driverId?: string): LocationResult => {
  if (reason === 'UNAUTHENTICATED') {
    // Tell the app once per socket so it can reconnect with a fresh token.
    if (!socket.__locationAuthNotified) {
      socket.__locationAuthNotified = true;
      socket.emit('LOCATION_AUTH_REQUIRED', { reason });
    }
  }
  if (reason !== 'OUT_OF_ORDER') {
    logger.warn(`[location] Rejected (${reason}) from socket ${socket.id} driver ${driverId ?? '?'}: ${JSON.stringify(raw)?.slice(0, 200)}`);
  }
  return { ok: false, reason };
};
