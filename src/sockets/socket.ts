import { Server, Socket } from 'socket.io';
import { Server as HttpServer } from 'http';
import { logger } from '../shared/logger';
import { TripService } from '../modules/trip/trip.service';
import { DriverService } from '../modules/drivers/driver.service';
import { notificationService } from '../services/notificationService';
import { TripSocketEvent, TripEventPayload } from './socket.types';
import { initAdminEventSubscriber } from '../shared/eventBus';
import registerChatSocket from './chat.socket';
import registerSupportSocket from './support.socket';
import registerKycSocket from './kyc.socket';
import jwt from 'jsonwebtoken';
import config from '../config';
import { createAdapter } from '@socket.io/redis-adapter';
import { getRedisClient, getPubClient, getSubClient } from '../shared/redis';
import { ingestDriverLocation, markLocationUnavailable, LocationResult } from './driverLocation';

let io: Server;

// -----------------------------------------------------------------------------
// Init
// -----------------------------------------------------------------------------

export const initSocket = (server: HttpServer): Server => {
  io = new Server(server, {
    cors: {
      origin: '*', // Restrict in production
      methods: ['GET', 'POST'],
      credentials: true,
    },
    transports: ['websocket', 'polling'],
  });

  // const pubClient = getRedisClient();
  // const subClient = pubClient.duplicate();
    const pubClient = getPubClient();
  const subClient = getSubClient();
  io.adapter(createAdapter(pubClient, subClient));

  io.use((socket: any, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) {
      // Fallback check: check handshake query or auth
      const authRole = String(socket.handshake.auth?.role || socket.handshake.query?.role || '').toUpperCase();
      const authId = String(socket.handshake.auth?.userId || socket.handshake.query?.userId || '');
      if (authId && (authRole === 'DRIVER' || authRole === 'USER')) {
        socket.role = authRole;
        socket.driverId = authRole === 'DRIVER' ? authId : undefined;
        socket.userId = authRole === 'USER' ? authId : undefined;
        socket.authVerified = false; // identity is client-claimed, not token-verified
        return next();
      }
      return next(new Error('Authentication error: No token provided'));
    }
    try {
      const decoded = jwt.verify(token, config.jwt.secret) as any;
      const roleUpper = String(decoded.role || socket.handshake.auth?.role || socket.handshake.query?.role || '').toUpperCase();
      const resolvedId = String(decoded.id || decoded.userId || decoded.driverId || socket.handshake.auth?.userId || socket.handshake.query?.userId || '');

      socket.role = roleUpper;
      socket.driverId = roleUpper === 'DRIVER' ? resolvedId : undefined;
      socket.userId = (roleUpper === 'USER' || roleUpper === 'CUSTOMER') ? resolvedId : undefined;
      // Verified only when the id came from the token itself, not from handshake fields.
      socket.authVerified = Boolean(decoded.id || decoded.userId || decoded.driverId);
      next();
    } catch (err) {
      // If verification failed but auth/query has driverId/userId, allow fallback
      const fallbackRole = String(socket.handshake.auth?.role || socket.handshake.query?.role || '').toUpperCase();
      const fallbackId = String(socket.handshake.auth?.userId || socket.handshake.query?.userId || '');
      if (fallbackId && (fallbackRole === 'DRIVER' || fallbackRole === 'USER')) {
        socket.role = fallbackRole;
        socket.driverId = fallbackRole === 'DRIVER' ? fallbackId : undefined;
        socket.userId = fallbackRole === 'USER' ? fallbackId : undefined;
        socket.authVerified = false; // token invalid/expired; identity is client-claimed
        return next();
      }
      next(new Error('Authentication error: Invalid token'));
    }
  });

  io.on('connection', async (socket: any) => {
    logger.info(`Socket authenticated & connected: ${socket.id} | Role: ${socket.role} | ID: ${socket.userId || socket.driverId}`);

    // Join Permanent Room
    if (socket.userId) {
      socket.join(`user_${socket.userId}`);
      logger.info(`User ${socket.userId} joined permanent room: user_${socket.userId}`);
    }
    if (socket.driverId) {
      socket.join(`driver_${socket.driverId}`);
      socket.join(`kyc_${socket.driverId}`);
      logger.info(`Driver ${socket.driverId} joined permanent rooms: driver_${socket.driverId} & kyc_${socket.driverId}`);
    }

    // Restore Active Trip
    try {
      let activeTrip: any = null;
      if (socket.userId) {
        const tripData = await TripService.getActiveTripByUserId(socket.userId);
        if (tripData?.activeTrips?.length > 0) {
          activeTrip = tripData.activeTrips[0];
        }
      } else if (socket.driverId) {
        activeTrip = await TripService.getActiveTrip(socket.driverId);
      }

      if (activeTrip && activeTrip.trip_id) {
        socket.join(`trip_${activeTrip.trip_id}`);
        logger.info(`Socket ${socket.id} auto-joined restored active trip room: trip_${activeTrip.trip_id}`);
      }
    } catch (err) {
      logger.error(`Error restoring active trip for socket ${socket.id}:`, err);
    }

    handleRoomJoins(socket);
    handleDriverLocation(socket);
    handleTripActions(socket);
    handleDisconnect(socket);

    //chat-socket
    registerChatSocket(io, socket);
    registerSupportSocket(io, socket);
    registerKycSocket(io, socket);
  });
  initAdminEventSubscriber(io); // receive events from admin backend via Redis pub/sub

  return io;
};

export const getIO = (): Server => {
  if (!io) {
    throw new Error('Socket.io not initialized. Call initSocket() first.');
  }
  return io;
};

// -----------------------------------------------------------------------------
// Handlers
// -----------------------------------------------------------------------------

const handleRoomJoins = (socket: any): void => {
  // Generic room join
  socket.on('join', (data: any) => {
    const roomName = typeof data === 'object' && data?.room ? data.room : data;
    if (roomName && typeof roomName === 'string') {
      socket.join(roomName);
      logger.info(`Socket ${socket.id} joined room: ${roomName}`);
    } else {
      logger.warn(`Socket ${socket.id} tried to join invalid room: ${JSON.stringify(data)}`);
    }
  });

  // Generic room leave
  socket.on('leave', (room: string) => {
    socket.leave(room);
    logger.info(`Socket ${socket.id} left room: ${room}`);
  });

  // ✅ User/Driver joining a trip room — BOTH join same room
  socket.on('joinRide', (data: { rideId: string; role: string; actorId: string }) => {
    const { rideId, role, actorId } = data;

    const tripRoom = `trip_${rideId}`;
    socket.join(tripRoom); // ✅ shared trip room

    // Also join personal room for direct messages
    if (role === 'USER') {
      socket.join(`user_${String(actorId)}`);
      logger.info(`User ${actorId} joined trip room: ${tripRoom}`);
    } else if (role === 'DRIVER') {
      socket.join(`driver_${String(actorId)}`);
      logger.info(`Driver ${actorId} joined trip room: ${tripRoom}`);
    }
  });

  // ✅ User/Driver leaving a trip room
  socket.on('leaveRide', (data: { rideId: string; role: string; actorId: string }) => {
    const { rideId, role, actorId } = data;

    const tripRoom = `trip_${rideId}`;
    socket.leave(tripRoom);

    if (role === 'USER') {
      logger.info(`User ${actorId} left trip room: ${tripRoom}`);
    } else if (role === 'DRIVER') {
      logger.info(`Driver ${actorId} left trip room: ${tripRoom}`);
    }
  });

  // Driver listening for incoming trip requests & KYC events
  socket.on('JOIN_DRIVER_ROOM', (driverId: any) => {
    if (!driverId) return;
    const cleanId = String(driverId);
    // A token-verified socket is bound to its driver; it may not switch identity.
    if (socket.authVerified && socket.driverId && socket.driverId !== cleanId) {
      logger.warn(`Socket ${socket.id} (driver ${socket.driverId}) tried JOIN_DRIVER_ROOM as ${cleanId} — ignored`);
      return;
    }
    socket.driverId = cleanId;
    socket.join(`driver_${cleanId}`);
    socket.join(`kyc_${cleanId}`);
    logger.info(`Driver ${cleanId} listening in rooms: driver_${cleanId} & kyc_${cleanId}`);
  });

  // User personal room (for direct notifications)
  socket.on('JOIN_USER_ROOM', (userId: string) => {
    if (!userId) return;
    socket.join(`user_${userId}`);
    logger.info(`User ${userId} listening in room: user_${userId}`);
  });
};

const handleDriverLocation = (socket: any): void => {
  const reply = (ack: unknown, result: LocationResult) => {
    if (typeof ack === 'function') ack(result);
  };

  // 1. Generic driver location update (online tracking, foreground + background)
  socket.on('driver_location_update', async (data: any, ack?: unknown) => {
    reply(ack, await ingestDriverLocation(socket, data || {}, 'tracker'));
  });

  // 1b. Driver app reports GPS disabled / permission denied
  socket.on('driver_location_unavailable', async (data: any, ack?: unknown) => {
    reply(ack, await markLocationUnavailable(socket, data || {}));
  });

  socket.on(
    'updateDriverLocation',
    async (data: {
      rideId: string;
      latitude: number;
      longitude: number;
      heading?: number;
      eta?: number;
      accuracy?: number;
      speed?: number;
      fixTimestamp?: number;
    }) => {
      // 1. Emit to Passenger (Unchanged)
      emitToRoom(`trip_${data.rideId}`, 'locationUpdate', {
        latitude: data.latitude,
        longitude: data.longitude,
        heading: data.heading,
        eta: data.eta,
      });

      // 2. Sync to Admin Map via Redis (validated, ordered, identity-checked)
      try {
        const redis = getRedisClient();
        // Quickly lookup which driver is doing this trip
        const driverId = await redis.get(`trip_driver:${data.rideId}`);
        if (driverId) {
          await ingestDriverLocation(
            socket,
            {
              lat: data.latitude,
              lng: data.longitude,
              heading: data.heading,
              accuracy: data.accuracy,
              speed: data.speed,
              fixTimestamp: data.fixTimestamp,
            },
            'trip',
            driverId,
          );
        }
      } catch (err) {
        logger.error(`Error updating driver location for trip ${data.rideId}:`, err);
      }
    }
  );

  socket.on(
    'user_location_update',
    (data: {
      tripId: string;
      userId: string;
      latitude: number;
      longitude: number;
      heading?: number;
    }) => {
      if (!data.tripId || !data.userId || data.latitude === undefined || data.longitude === undefined) return;
      
      emitToRoom(`trip_${data.tripId}`, 'userLocationUpdate', {
        userId: data.userId,
        latitude: data.latitude,
        longitude: data.longitude,
        heading: data.heading,
      });
      // logger.info(`📡 Broadcasted userLocationUpdate for trip_${data.tripId} | Lat: ${data.latitude.toFixed(5)} Lng: ${data.longitude.toFixed(5)}`);
    }
  );
};

const handleTripActions = (socket: any): void => {
  // ─── Accept Trip ──────────────────────────────────────────────
  socket.on(
    'ACCEPT_TRIP',
    async (
      data: { tripId: string; driverId: string },
      callback?: (response: { success: boolean; trip?: any; message?: string }) => void
    ) => {
      try {
        const { tripId, driverId } = data;
        const trip = await TripService.acceptTrip(tripId, driverId);
        callback?.({ success: true, trip });
      } catch (error: any) {
        logger.error(`ACCEPT_TRIP error: ${error.message}`);
        callback?.({ success: false, message: error.message || 'Failed to accept trip' });
      }
    }
  );

  // ─── Start Trip ───────────────────────────────────────────────
  socket.on(
    'START_TRIP',
    async (
      data: { tripId: string; driverId: string },
      callback?: (response: { success: boolean; trip?: any; message?: string }) => void
    ) => {
      try {
        const { tripId, driverId } = data;
        const trip = await TripService.startTrip(tripId);
        callback?.({ success: true, trip });
      } catch (error: any) {
        logger.error(`START_TRIP error: ${error.message}`);
        callback?.({ success: false, message: error.message || 'Failed to start trip' });
      }
    }
  );

  // ─── Complete Trip ────────────────────────────────────────────
  socket.on(
    'COMPLETE_TRIP',
    async (
      data: { tripId: string },
      callback?: (response: { success: boolean; trip?: any; message?: string }) => void
    ) => {
      try {
        const { tripId } = data;
        const trip = await TripService.completeTrip(tripId);
        callback?.({ success: true, trip });
      } catch (error: any) {
        logger.error(`COMPLETE_TRIP error: ${error.message}`);
        callback?.({ success: false, message: error.message || 'Failed to complete trip' });
      }
    }
  );

  // ─── Cancel Trip ──────────────────────────────────────────────
  socket.on(
    'CANCEL_TRIP',
    async (
      data: { tripId: string; cancelBy: string; cancelReason: string; notes?: string },
      callback?: (response: { success: boolean; trip?: any; message?: string }) => void
    ) => {
      try {
        const { tripId, cancelBy, cancelReason, notes } = data;
        const trip = await TripService.cancelTrip(
          tripId,
          '',
          cancelReason as any,
          cancelBy as any,
          notes || ''
        );
        callback?.({ success: true, trip });
      } catch (error: any) {
        logger.error(`CANCEL_TRIP error: ${error.message}`);
        callback?.({ success: false, message: error.message || 'Failed to cancel trip' });
      }
    }
  );
};

const handleDisconnect = (socket: any): void => {
  socket.on('disconnect', () => {
    logger.info(`Socket disconnected: ${socket.id}`);
    
    // If the socket is authenticated as a driver
    if (socket.driverId) {
      const driverId = socket.driverId;
      
      // Wait 60 seconds to see if this was just a temporary network drop
      setTimeout(async () => {
        try {
          const redis = getRedisClient();
          
          // 1. Check if driver has reconnected/sent heartbeat recently
          const lastUpdatedStr = await redis.hget(`driver_info:${driverId}`, 'last_updated');
          const lastUpdated = lastUpdatedStr ? parseInt(lastUpdatedStr) : 0;
          const timeSinceLastUpdate = Date.now() - lastUpdated;

          // If they sent a heartbeat within the last 60 seconds, they are fine
          if (timeSinceLastUpdate < 60000) {
            return; 
          }

          // 2. Check if the driver is currently on an active trip
          const activeTrip = await TripService.getActiveTrip(driverId);
          
          if (activeTrip && ['LIVE', 'STARTED', 'ON_TRIP', 'ARRIVED'].includes(activeTrip.trip_status as string)) {
            logger.warn(`Driver ${driverId} went offline during active trip ${activeTrip.trip_id || activeTrip.id}. Sending Wake-Up Push.`);

            // 3. Get driver's FCM token from database
            const driver = await DriverService.getDriverById(driverId);
            if (driver && driver.fcm_token) {
              
              // 4. Send the High Priority Wake-Up Push
              await notificationService.sendPushNotification(driver.fcm_token, {
                title: "🚗 You have an active trip!",
                body: "Tap here to return to your trip. Location tracking has stopped.",
                data: {
                  type: "ACTIVE_TRIP_WAKEUP",
                  trip_id: String(activeTrip.trip_id || activeTrip.id)
                }
              });
            }
          }
        } catch (error) {
          logger.error(`Error in disconnect handler for driver ${driverId}:`, error);
        }
      }, 60000); // 60 seconds delay
    }
  });
};

// -----------------------------------------------------------------------------
// Emit Helpers
// -----------------------------------------------------------------------------

export const emitToRoom = (room: string, event: string, data: unknown): void => {
  if (io) {
    io.to(room).emit(event, data);
  }
};

export const emitToAll = (event: string, data: any): void => {
  if (io) {
    io.emit(event, data);
  }
};

export const broadcastTripUpdate = (tripId: string, data: unknown): void => {
  emitToRoom(`trip_${tripId}`, 'trip_updated', data);
};

export const emitToDriver = (driverId: string, event: string, data: unknown): void => {
  emitToRoom(`driver_${driverId}`, event, data);
};

// ─── Unified Trip Room Emitter ───────────────────────────────────
export const emitTripUpdate = (
  tripId: string,
  event: TripSocketEvent,
  data: TripEventPayload
): void => {
  emitToRoom(`trip_${tripId}`, event, {
    ...data,
    timestamp: new Date().toISOString(),
  });
};

// ─── Emit Trip Removed ───────────────────────────────────────────
export const emitTripRemoved = (tripId: string): void => {
  emitToRoom(`trip_${tripId}`, 'TRIP_REMOVED', {
    tripId,
    timestamp: new Date().toISOString(),
  });
  
  // Also emit globally so all drivers who received the request can remove it from their queues
  try {
    const io = getIO();
    io.emit('TRIP_REMOVED', {
      tripId,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('Failed to emit global TRIP_REMOVED', error);
  }
};

// ─── Emit to specific actor only ────────────────────────────────
export const emitToUser = (
  userId: string,
  event: TripSocketEvent,
  data: TripEventPayload
): void => {
  emitToRoom(`user_${userId}`, event, {
    ...data,
    timestamp: new Date().toISOString(),
  });
};
