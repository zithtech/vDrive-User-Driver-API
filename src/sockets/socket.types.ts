// shared/tripSocket.types.ts

export enum TripSocketEvent {
  //Trips
  NEW_TRIP_REQUEST = 'NEW_TRIP_REQUEST',
  TRIP_REQUESTED = 'TRIP_REQUESTED',
  TRIP_ACCEPTED = 'TRIP_ACCEPTED',
  TRIP_STARTED = 'TRIP_STARTED',
  TRIP_COMPLETED = 'TRIP_COMPLETED',
  TRIP_CANCELLED = 'TRIP_CANCELLED',
  TRIP_MID_CANCELLED = 'TRIP_MID_CANCELLED',
  TRIP_UPDATED = 'TRIP_UPDATED',
  TRIP_ASSIGNED = 'TRIP_ASSIGNED',
  TRIP_REMOVED = 'TRIP_REMOVED',
  TRIP_STATUS_CHANGED = 'TRIP_STATUS_CHANGED',
  DESTINATION_REACHED = 'DESTINATION_REACHED',
  WAIT_TIME_UPDATE = 'WAIT_TIME_UPDATE',
  WAITING = 'WAITING',
  RETURN_STARTED = 'RETURN_STARTED',
  RETURN_REACHED = 'RETURN_REACHED',

  // Time-based pricing (sent after the change is saved; clients re-fetch GET /trips/:id/fare on reconnect)
  RIDE_FARE_UPDATED = 'RIDE_FARE_UPDATED',
  DAY_HALT_STARTED = 'DAY_HALT_STARTED',
  DAY_HALT_RESUMED = 'DAY_HALT_RESUMED',
  RIDE_FARE_FINALIZED = 'RIDE_FARE_FINALIZED',

  //Driver
  DRIVER_LOCATION = 'DRIVER_LOCATION',
  DRIVER_AVAILABLE = 'DRIVER_AVAILABLE',
  DRIVER_UNAVAILABLE = 'DRIVER_UNAVAILABLE',
}

export interface TripEventPayload {
  tripId: string;
  status?: string;
  trip?: any;
  cancelledBy?: string;
  cancelReason?: string;
  notes?: string;
  driver?: {
    id?: string;
    name?: string;
    phone?: string;
    rating?: number;
    otp?: number;
    profilePic?: string;
    current_lat?: number;
    current_lng?: number;
    heading?: number;
  };
  message?: string;
  timestamp?: string;
  passengerName?: string;
  /** Time-based pricing: current or final fare view (see TripFareService.view). */
  fare?: any;
}
