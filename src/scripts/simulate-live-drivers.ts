/**
 * DEV ONLY — live driver map simulator.
 *
 * Feeds fake drivers through the REAL live-location code (validation, ordering, ride state,
 * admin event bus) so the admin live map can be exercised without phones:
 *   simulator → ingestDriverLocation / applyTripStatus → Redis + bus → admin-BE → admin map
 *
 * Scenarios (repeat every 120 s):
 *   #1 ride lifecycle  : accepted (orange) → arrived → started (blue) → completed (green)
 *   #2 goes silent     : stops sending, stays online → map shows "Location stale" after 60 s
 *   #3 GPS turned off  : "Location unavailable" (grey), then recovers
 *   #4 goes offline    : disappears from the map, comes back online 15 s later
 *   #5 out-of-order    : sends an old fix every 30 s → rejected (marker must NOT jump back)
 *   #6 teleport        : one > 2 km jump (marker jumps instead of sliding across the city)
 *   #5–#8 drive slowly near T. Nagar → clustered when zoomed out
 *
 * Usage (from vDrive-User-Driver-API, admin-BE running):
 *   npm run simulate:live                    # 8 drivers, Ctrl+C to stop (cleans up)
 *   npm run simulate:live -- --count 30      # more drivers
 *   npm run simulate:live -- --real          # use real driver profiles (read-only) for names/photos
 *   npm run simulate:live -- --verify        # ~15 s self-check, exits 0 (pass) / 1 (fail)
 *   npm run simulate:live -- --cleanup       # remove leftover simulated drivers (after a crash)
 *
 * Writes only Redis keys for the simulated drivers + bus events. Never touches Postgres.
 * Note: fake drivers have no trips in Postgres, so the admin map's 60 s resync shows them as
 * Available again until the next ride event — expected in simulation.
 */
import 'dotenv/config';
import { connectRedis, disconnectRedis, getRedisClient } from '../shared/redis';
import { notifyAdmin, CHANNEL_TO_ADMIN } from '../shared/eventBus';
import { ingestDriverLocation, markLocationUnavailable } from '../sockets/driverLocation';
import { applyTripStatus } from '../modules/drivers/driverRideState';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string, def: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : def;
};

const VERIFY = flag('verify');
const COUNT = Math.max(6, opt('count', 8));
/** Real seconds per scenario second (verify mode runs ~10x faster). */
const SCALE = VERIFY ? 0.1 : 1;
const TICK_MS = VERIFY ? 300 : 3000;
const LOOP_S = 120;

// ---- safety --------------------------------------------------------------------------------
const redisHost = (() => {
  try {
    return new URL(process.env.REDIS_URL || '').hostname;
  } catch {
    return '';
  }
})();
if (process.env.NODE_ENV === 'production' || (!['localhost', '127.0.0.1', '::1'].includes(redisHost) && !flag('allow-remote-redis'))) {
  console.error(`Refusing to run: NODE_ENV=${process.env.NODE_ENV}, Redis host "${redisHost}". Local Redis only (or --allow-remote-redis).`);
  process.exit(2);
}

// ---- model ---------------------------------------------------------------------------------
interface SimDriver {
  id: string;
  lat: number;
  lng: number;
  heading: number;
  speed: number; // m/s
  lastFix: number;
  sending: boolean;
  online: boolean;
  tripId?: string;
}

const CHENNAI = { minLat: 12.95, maxLat: 13.16, minLng: 80.17, maxLng: 80.29 };
const T_NAGAR = { lat: 13.0418, lng: 80.2341 };
const rand = (a: number, b: number) => a + Math.random() * (b - a);

const socketFor = (d: SimDriver) => ({ id: `sim-${d.id}`, role: 'DRIVER', driverId: d.id, authVerified: true, emit: () => {} });

const makeDrivers = (ids: string[]): SimDriver[] =>
  ids.map((id, i) => {
    const clustered = i >= 4 && i <= 7;
    return {
      id,
      lat: clustered ? T_NAGAR.lat + rand(-0.002, 0.002) : rand(CHENNAI.minLat, CHENNAI.maxLat),
      lng: clustered ? T_NAGAR.lng + rand(-0.002, 0.002) : rand(CHENNAI.minLng, CHENNAI.maxLng),
      heading: rand(0, 360),
      speed: clustered ? rand(1.5, 3) : rand(5, 12), // ~5–40 km/h
      lastFix: 0,
      sending: true,
      online: false,
    };
  });

const step = (d: SimDriver, dtS: number) => {
  d.heading = (d.heading + rand(-20, 20) + 360) % 360;
  const dist = d.speed * dtS;
  d.lat += (dist * Math.cos((d.heading * Math.PI) / 180)) / 111_320;
  d.lng += (dist * Math.sin((d.heading * Math.PI) / 180)) / (111_320 * Math.cos((d.lat * Math.PI) / 180));
  if (d.lat < CHENNAI.minLat || d.lat > CHENNAI.maxLat || d.lng < CHENNAI.minLng || d.lng > CHENNAI.maxLng) {
    d.heading = (d.heading + 180) % 360;
    d.lat = Math.min(CHENNAI.maxLat, Math.max(CHENNAI.minLat, d.lat));
    d.lng = Math.min(CHENNAI.maxLng, Math.max(CHENNAI.minLng, d.lng));
  }
};

// ---- actions (same Redis/bus effects as the real goOnline/goOffline + socket handlers) ------
const results: Record<string, number> = {};
const count = (k: string) => (results[k] = (results[k] || 0) + 1);

const sendFix = async (d: SimDriver, fixTs = Date.now()) => {
  d.lastFix = Math.max(d.lastFix, fixTs);
  const r = await ingestDriverLocation(
    socketFor(d),
    { driverId: d.id, lat: d.lat, lng: d.lng, accuracy: Math.round(rand(4, 15)), heading: d.heading, speed: d.speed, fixTimestamp: fixTs },
    'tracker',
  );
  count(r.ok ? `ok:${r.kind}` : `rejected:${r.reason}`);
  return r;
};

const goOnline = async (d: SimDriver) => {
  await getRedisClient().sadd('online_drivers', d.id);
  d.online = true;
  d.sending = true;
  notifyAdmin('DRIVER_STATUS_UPDATE', { driverId: d.id, status: 'ONLINE', timestamp: Date.now() });
  await sendFix(d);
};

const goOffline = async (d: SimDriver) => {
  const r = getRedisClient();
  await r.srem('online_drivers', d.id);
  await r.zrem('driver_locations', d.id);
  await r.del(`driver_info:${d.id}`);
  d.online = false;
  notifyAdmin('DRIVER_STATUS_UPDATE', { driverId: d.id, status: 'OFFLINE', timestamp: Date.now() });
};

const log = (msg: string) => console.log(`${new Date().toLocaleTimeString()}  ${msg}`);

// ---- scenario timeline (scenario seconds within each 120 s loop) ---------------------------
type Cue = { at: number; run: (ds: SimDriver[], loop: number) => Promise<void> | void; label: string };
const CUES: Cue[] = [
  { at: 10, label: '#1 accepted a ride (orange)', run: async ([a], l) => { a.tripId = `sim-trip-${l}`; await applyTripStatus(a.tripId, 'ACCEPTED', a.id); } },
  { at: 20, label: '#2 went silent (stale in ~60 s)', run: ([, b]) => { b.sending = false; } },
  { at: 25, label: '#1 arrived at pickup', run: async ([a]) => { if (a.tripId) await applyTripStatus(a.tripId, 'ARRIVED', a.id); } },
  { at: 30, label: '#3 GPS turned off (grey)', run: async ([, , c]) => { c.sending = false; await markLocationUnavailable(socketFor(c), { driverId: c.id, reason: 'GPS_DISABLED' }); } },
  { at: 35, label: '#1 started the ride (blue)', run: async ([a]) => { if (a.tripId) await applyTripStatus(a.tripId, 'LIVE', a.id); } },
  { at: 45, label: '#4 went offline (removed)', run: async ([, , , d]) => { await goOffline(d); } },
  { at: 50, label: '#6 jumped > 2 km', run: async (ds) => { const f = ds[5]; f.lat += 0.03; f.lng -= 0.02; await sendFix(f); } },
  { at: 60, label: '#4 back online', run: async ([, , , d]) => { await goOnline(d); } },
  { at: 70, label: '#3 GPS back on', run: async ([, , c]) => { c.sending = true; await sendFix(c); } },
  { at: 75, label: '#1 completed the ride (green)', run: async ([a]) => { if (a.tripId) await applyTripStatus(a.tripId, 'COMPLETED', a.id); a.tripId = undefined; } },
  { at: 110, label: '#2 sending again', run: ([, b]) => { b.sending = true; } },
];
// #5: an old fix every 30 s — must be rejected as OUT_OF_ORDER.
for (const at of [15, 45, 75, 105]) {
  CUES.push({
    at,
    label: '#5 sent an out-of-order (old) fix',
    run: async (ds) => {
      const e = ds[4];
      const real = { lat: e.lat, lng: e.lng };
      e.lat -= 0.01; // the stale position — must not be accepted
      const r = await ingestDriverLocation(socketFor(e), { driverId: e.id, lat: e.lat, lng: e.lng, fixTimestamp: e.lastFix - 20_000 }, 'tracker');
      Object.assign(e, real);
      count(r.ok ? 'BUG:out-of-order-accepted' : `rejected:${r.reason}`);
    },
  });
}
CUES.sort((x, y) => x.at - y.at);

// ---- main ----------------------------------------------------------------------------------
const pickIds = async (): Promise<string[]> => {
  if (flag('real')) {
    const { query, connectDatabase } = await import('../shared/database');
    await connectDatabase();
    const { rows } = await query('SELECT id::text AS id FROM drivers WHERE is_deleted = false ORDER BY updated_at DESC NULLS LAST LIMIT $1', [COUNT]);
    if (rows.length >= 6) return rows.map((r: { id: string }) => r.id);
    console.warn('Fewer than 6 real drivers found; using fake ids.');
  }
  return Array.from({ length: COUNT }, (_, i) => `sim-driver-${String(i + 1).padStart(2, '0')}`);
};

const main = async () => {
  await connectRedis();
  const redis = getRedisClient();

  if (flag('cleanup')) {
    const leftovers = (await redis.smembers('online_drivers')).filter((id) => id.startsWith('sim-driver-'));
    for (const id of leftovers) {
      await goOffline({ id } as SimDriver);
    }
    log(`Removed ${leftovers.length} leftover simulated driver(s).`);
    await disconnectRedis();
    process.exit(0);
  }
  const ids = await pickIds();
  const drivers = makeDrivers(ids);

  const realOnline = new Set(await redis.smembers('online_drivers'));
  const clash = ids.filter((id) => realOnline.has(id));
  if (clash.length) {
    console.error(`Refusing: ${clash.length} chosen driver(s) are really online right now. Run without --real or later.`);
    process.exit(2);
  }

  // Verify mode: watch what reaches the admin bus.
  const busEvents: { event: string; data: any }[] = [];
  let sub: ReturnType<typeof redis.duplicate> | null = null;
  if (VERIFY) {
    sub = redis.duplicate();
    await sub.connect().catch(() => {});
    await sub.subscribe(CHANNEL_TO_ADMIN);
    sub.on('message', (_c: string, raw: string) => {
      const m = JSON.parse(raw);
      if (ids.includes(m?.data?.driverId)) busEvents.push({ event: m.event, data: m.data });
    });
  }

  let stopping = false;
  let cleanupPromise: Promise<void> | null = null;
  // Every caller awaits the same cleanup (Ctrl+C under npm delivers SIGINT twice).
  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      stopping = true;
      log('Cleaning up simulated drivers…');
      for (const d of drivers) if (d.online) await goOffline(d);
      for (const d of drivers) await redis.del(`driver_info:${d.id}`);
    })());
  const stop = async () => {
    await cleanup();
    process.exit(0); // exit closes Redis; disconnecting first would fail the loop's in-flight update
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  log(`Simulating ${drivers.length} drivers${flag('real') ? ' (real profiles)' : ''}. Open /live-tracking in the admin app. Ctrl+C to stop.`);
  for (const d of drivers) await goOnline(d);

  const start = Date.now();
  let lastTick = Date.now();
  let loop = 0;
  let cueIdx = 0;
  const verifyEndS = 85; // through the ride completion and the reconnect scenarios

  while (!stopping) {
    await new Promise((r) => setTimeout(r, TICK_MS));
    const now = Date.now();
    const dtS = (now - lastTick) / 1000 / SCALE;
    lastTick = now;
    const scenarioS = (now - start) / 1000 / SCALE;
    const inLoop = scenarioS - loop * LOOP_S;

    while (cueIdx < CUES.length && CUES[cueIdx].at <= inLoop) {
      const cue = CUES[cueIdx++];
      log(cue.label);
      await cue.run(drivers, loop);
    }
    if (inLoop >= LOOP_S) {
      loop++;
      cueIdx = 0;
    }

    for (const d of drivers) {
      if (!d.online || !d.sending) continue;
      step(d, dtS);
      await sendFix(d);
    }

    if (VERIFY && scenarioS >= verifyEndS) break;
  }

  if (!VERIFY) return;

  // ---- verify ----
  await new Promise((r) => setTimeout(r, 500)); // let the last bus messages arrive
  const [a, b, c, d, e] = drivers;
  const ev = (id: string, event: string) => busEvents.filter((x) => x.data.driverId === id && x.event === event);
  const rideSeq = ev(a.id, 'DRIVER_RIDE_STATUS_UPDATE').map((x) => x.data.rideStatus);
  const bSilentLocations = ev(b.id, 'DRIVER_LOCATION_UPDATE').filter((x) => x.data.timestamp > start + 21_000 * SCALE).length;

  const checks: [string, boolean, unknown][] = [
    ['every driver announced ONLINE', drivers.every((x) => ev(x.id, 'DRIVER_STATUS_UPDATE').some((s) => s.data.status === 'ONLINE')), ''],
    ['moving drivers broadcast moves', ev(drivers[6].id, 'DRIVER_LOCATION_UPDATE').filter((x) => x.data.kind === 'move').length > 5, ev(drivers[6].id, 'DRIVER_LOCATION_UPDATE').length],
    ['#1 ride: arriving → on ride → available', JSON.stringify(rideSeq.filter((s, i) => s !== rideSeq[i - 1])) === JSON.stringify(['ARRIVING_PICKUP', 'ON_RIDE', 'AVAILABLE']), rideSeq],
    ['#2 silent: no locations while silent', bSilentLocations === 0, bSilentLocations],
    ['#3 GPS off: unavailable event', ev(c.id, 'DRIVER_LOCATION_UNAVAILABLE').length === 1, ev(c.id, 'DRIVER_LOCATION_UNAVAILABLE').length],
    ['#4 offline then online', JSON.stringify(ev(d.id, 'DRIVER_STATUS_UPDATE').map((x) => x.data.status)) === JSON.stringify(['ONLINE', 'OFFLINE', 'ONLINE']), ev(d.id, 'DRIVER_STATUS_UPDATE').map((x) => x.data.status)],
    ['#5 old fixes rejected, none accepted', (results['rejected:OUT_OF_ORDER'] || 0) >= 2 && !results['BUG:out-of-order-accepted'], results],
    ['#5 no event published for old fixes', ev(e.id, 'DRIVER_LOCATION_UPDATE').every((x) => x.data.lat > e.lat - 0.005), ''],
    ['no other rejections', Object.keys(results).filter((k) => k.startsWith('rejected:') && k !== 'rejected:OUT_OF_ORDER').length === 0, results],
  ];

  await cleanup();
  const leftovers = (await redis.smembers('online_drivers')).filter((id) => ids.includes(id)).length + (await redis.exists(...ids.map((id) => `driver_info:${id}`)));
  checks.push(['cleanup leaves no simulated state', leftovers === 0, leftovers]);

  let fail = 0;
  for (const [name, ok, detail] of checks) {
    if (!ok) fail++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  → ${JSON.stringify(detail)}`}`);
  }
  console.log(`${checks.length - fail}/${checks.length} passed · bus events seen: ${busEvents.length}`);
  await sub?.quit();
  await disconnectRedis();
  process.exit(fail ? 1 : 0);
};

main().catch(async (err) => {
  console.error(err);
  process.exit(2);
});
