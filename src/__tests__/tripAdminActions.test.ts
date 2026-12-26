declare const jest: any;

/*
 * Two trip rules the admin panel relies on:
 *  - moving a trip from one driver to another (before either accepts) frees the first driver
 *    and takes the trip off their screen;
 *  - cancelling a trip that has started is a mid-trip cancellation, whatever started status it
 *    is in (live, waiting, day halt, return leg), not a plain cancellation.
 * Repositories, sockets and notifications are stubbed: no database, no network.
 */

const mockTrip: { current: any } = { current: null };
const mockDrivers: Record<string, any> = {};
const mockDriverUpdates: { id: string; data: any }[] = [];
const mockEmits: { room: string; event: string; payload: any }[] = [];
const mockCancelCalls: any[] = [];

jest.mock('../modules/trip/trip.repository', () => ({
  TripRepository: {
    findById: jest.fn(async () => mockTrip.current),
    cancelTrip: jest.fn(async (id: string, status: string, reason: string, by: string, notes: string) => {
      mockCancelCalls.push({ id, status, reason, by, notes });
      return { ...mockTrip.current, trip_status: status, cancel_reason: reason, cancel_by: by };
    }),
  },
}));
jest.mock('../modules/drivers/driver.repository', () => ({
  DriverRepository: {
    findById: jest.fn(async (id: string) => mockDrivers[id] ?? null),
    update: jest.fn(async (id: string, data: any) => {
      mockDriverUpdates.push({ id, data });
      return { id, ...data };
    }),
    getFcmTokenById: jest.fn(async () => null),
  },
}));
jest.mock('../sockets/socket', () => ({
  emitToRoom: jest.fn((room: string, event: string, payload: any) => mockEmits.push({ room, event, payload })),
  emitTripUpdate: jest.fn(),
  emitTripRemoved: jest.fn(),
  broadcastTripUpdate: jest.fn(),
  getIO: jest.fn(() => ({ to: () => ({ emit: jest.fn() }) })),
}));
jest.mock('../shared/redis', () => {
  // A client whose every command resolves to nothing.
  const client = new Proxy({}, { get: () => jest.fn(async () => null) });
  return {
    acquireLock: jest.fn(async () => true),
    releaseLock: jest.fn(async () => undefined),
    getRedisClient: jest.fn(() => client),
    getPubClient: jest.fn(() => client),
  };
});
jest.mock('../shared/database', () => ({ query: jest.fn(async () => ({ rows: [] })) }));
jest.mock('../shared/eventBus', () => ({ notifyAdmin: jest.fn(), publishAdminTripUpdate: jest.fn() }));
jest.mock('../modules/notifications', () => ({
  DriverNotifications: new Proxy({}, { get: () => jest.fn(async () => undefined) }),
  UserNotifications: new Proxy({}, { get: () => jest.fn(async () => undefined) }),
}));
jest.mock('../modules/notifications/notification.service', () => ({
  NotificationService: { sendNotificationToDriver: jest.fn(async () => undefined) },
}));
jest.mock('../modules/triptransactions/triptransaction.service', () => ({
  TripTransactionService: { logEvent: jest.fn(async () => undefined) },
}));
jest.mock('../modules/finance/cancellation-fee.service', () => ({
  CancellationFeeService: { recordSafely: jest.fn(async () => ({ recorded: true })) },
}));
jest.mock('../modules/users/user.repository', () => ({
  UserRepository: { getFcmTokenById: jest.fn(async () => null) },
}));

import { TripService } from '../modules/trip/trip.service';

const TRIP = 'aaaaaaaa-0000-4000-8000-000000000001';
const OLD = 'dddddddd-0000-4000-8000-000000000001';
const NEW = 'dddddddd-0000-4000-8000-000000000002';

beforeEach(() => {
  mockDriverUpdates.length = 0;
  mockEmits.length = 0;
  mockCancelCalls.length = 0;
  for (const k of Object.keys(mockDrivers)) delete mockDrivers[k];
  mockDrivers[OLD] = { id: OLD, availability: { status: 'ON_TRIP', lat: 1 } };
  mockDrivers[NEW] = { id: NEW, availability: { status: 'ONLINE' } };
});

describe('assignToDriver', () => {
  beforeEach(() => {
    // updateTrip does the write and its own logging; only the assignment logic is under test here.
    jest.spyOn(TripService, 'updateTrip').mockImplementation(async (_id: string, data: any) => {
      mockTrip.current = { ...mockTrip.current, ...data };
      return mockTrip.current;
    });
  });

  it('frees the driver the trip is moved away from, and tells their app', async () => {
    mockTrip.current = { trip_id: TRIP, trip_status: 'ASSIGNED', driver_id: OLD, booking_type: 'LIVE' };
    await TripService.assignToDriver(TRIP, NEW);

    const oldUpdate = mockDriverUpdates.find((u) => u.id === OLD);
    expect(oldUpdate?.data.availability).toEqual({ status: 'ONLINE', lat: 1 });
    expect(mockDriverUpdates.find((u) => u.id === NEW)?.data.availability.status).toBe('ON_TRIP');
    expect(mockEmits).toContainEqual({ room: `driver_${OLD}`, event: 'TRIP_REMOVED', payload: { tripId: TRIP } });
  });

  it('touches no other driver on a first assignment', async () => {
    mockTrip.current = { trip_id: TRIP, trip_status: 'REQUESTED', driver_id: null, booking_type: 'LIVE' };
    await TripService.assignToDriver(TRIP, NEW);
    expect(mockDriverUpdates.map((u) => u.id)).toEqual([NEW]);
    expect(mockEmits.some((e) => e.event === 'TRIP_REMOVED')).toBe(false);
  });

  it('refuses once a driver has accepted', async () => {
    mockTrip.current = { trip_id: TRIP, trip_status: 'ACCEPTED', driver_id: OLD, booking_type: 'LIVE' };
    await expect(TripService.assignToDriver(TRIP, NEW)).rejects.toMatchObject({ statusCode: 400 });
    expect(mockDriverUpdates).toHaveLength(0);
  });
});

describe('cancelTrip by an admin', () => {
  const cases: [string, string][] = [
    ['REQUESTED', 'CANCELLED'],
    ['ACCEPTED', 'CANCELLED'],
    ['ARRIVED', 'CANCELLED'],
    ['LIVE', 'MID_CANCELLED'],
    ['WAITING', 'MID_CANCELLED'],
    ['DAY_HALT', 'MID_CANCELLED'],
    ['DESTINATION_REACHED', 'MID_CANCELLED'],
    ['RETURN_STARTED', 'MID_CANCELLED'],
    ['RETURN_REACHED', 'MID_CANCELLED'],
  ];
  for (const [from, to] of cases) {
    it(`a ${from} trip becomes ${to}`, async () => {
      mockTrip.current = { trip_id: TRIP, trip_status: from, driver_id: OLD, user_id: null };
      await TripService.cancelTrip(TRIP, from, 'TECHNICAL_ISSUE' as any, 'ADMIN' as any, 'App crashed');
      expect(mockCancelCalls[0]).toMatchObject({ status: to, by: 'ADMIN', reason: 'TECHNICAL_ISSUE' });
    });
  }

  it('will not cancel a finished trip', async () => {
    mockTrip.current = { trip_id: TRIP, trip_status: 'COMPLETED', driver_id: OLD };
    await expect(TripService.cancelTrip(TRIP, 'COMPLETED', 'OTHER' as any, 'ADMIN' as any, '')).rejects.toMatchObject({ statusCode: 400 });
  });
});
