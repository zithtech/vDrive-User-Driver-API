import axios from 'axios';
import config from '../../config';
import { getIO, emitToRoom, emitToAll } from '../../sockets/socket';
import { logger } from '../../shared/logger';
import { SosRepository } from './sos.repository';
import { DriverRepository } from '../drivers/driver.repository';
import { UserRepository } from '../users/user.repository';
import { TripRepository } from '../trip/trip.repository';
import { UserStatus } from '../../enums/user.enums';
import { DriverNotifications, UserNotifications } from '../notifications';
import { SosActorType } from './sos.constants';

const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/** Never let audit logging break the SOS flow itself. */
const safeLog = async (...args: Parameters<typeof SosRepository.addLog>) => {
  try {
    await SosRepository.addLog(...args);
  } catch (error) {
    logger.error(`Failed to write SOS log (${args[3]}) for SOS ${args[0]}:`, error);
  }
};

export class SosService {
  static async triggerSos(user_id: string, user_type: 'driver' | 'customer', trip_id?: string) {
    // 1. Check if SOS already active for this user
    let sosEvent = await SosRepository.findActiveSosByUser(user_id, user_type);
    const isNewEvent = !sosEvent;

    if (isNewEvent) {
      // 2. Automatically associate active trip if missing for drivers
      let associatedTripId = trip_id;
      if (user_type === 'driver' && !associatedTripId) {
        const activeTrip = await TripRepository.findActiveByDriverId(user_id);
        if (activeTrip) {
          associatedTripId = activeTrip.trip_id;
          logger.info(
            `Automatically associated active trip ${associatedTripId} with SOS for driver ${user_id}`
          );
        }
      }

      // 3. Create new SOS event
      sosEvent = await SosRepository.createSosEvent(user_id, user_type, associatedTripId);
      await safeLog(sosEvent.id, user_type, user_id, 'TRIGGERED', null, associatedTripId ? { trip_id: associatedTripId } : null);
    }

    if (!sosEvent) {
      throw new Error('Failed to create or find active SOS event');
    }

    return await this.getEnrichedSosData(sosEvent, isNewEvent);
  }

  static async getActiveSosWithDetails() {
    const activeEvents = await SosRepository.findAllActiveSos();
    const enrichedEvents = await Promise.all(
      activeEvents.map((event) => this.getEnrichedSosData(event, false))
    );
    return enrichedEvents;
  }

  private static async getEnrichedSosData(sosEvent: any, isNewEvent: boolean) {
    const { user_id, user_type, trip_id: currentTripId } = sosEvent;

    // Fetch Enriched Data for Alerting
    let enrichedUserData: any = null;

    if (user_type === 'driver') {
      const driver = await DriverRepository.findById(user_id);
      if (driver) {
        enrichedUserData = {
          full_name: driver.full_name || `${driver.first_name} ${driver.last_name}`,
          phone_number: driver.phone_number,
          alternate_contact: driver.alternate_contact || null,
          email: driver.email || null,
          address: driver.address || null,
          profile_pic_url: driver.profile_pic_url || driver.profilePicUrl || null,
          t2d_id: driver.t2d_id,
          type: 'driver',
          current_lat: driver.current_lat,
          current_lng: driver.current_lng,
          created_at: driver.created_at || null,
          trusted_contact: driver.trusted_contact || null,
        };
      }
    } else {
      const user = await UserRepository.findById(user_id, UserStatus.ACTIVE);
      enrichedUserData = user
        ? {
            full_name: user.full_name || `${user.first_name} ${user.last_name}`,
            phone_number: user.phone_number,
            alternate_contact: user.alternate_contact || null,
            email: user.email || null,
            profile_url: user.profile_url || null,
            t2d_id: user.user_code,
            type: 'customer',
            emergency_contacts: user.emergency_contacts || null,
            created_at: user.created_at || null,
          }
        : null;
    }

    const trip = currentTripId ? await TripRepository.findById(currentTripId) : null;

    // Fetch trusted contacts from DB for the SOS user
    const trustedContacts = await SosRepository.getTrustedContacts(user_id, user_type);

    let acknowledgedByName: string | null = null;
    try {
      acknowledgedByName = await SosRepository.getAdminName(sosEvent.acknowledged_by);
    } catch (error) {
      logger.error('Failed to look up SOS handler name:', error);
    }

    const enrichedData = {
      ...sosEvent,
      acknowledged_by_name: acknowledgedByName,
      user: enrichedUserData,
      trip: trip
        ? {
            trip_id: trip.trip_id,
            trip_code: (trip as any).trip_code || null,
            pickup_address: trip.pickup_address,
            drop_address: trip.drop_address,
            status: trip.trip_status,
            ride_type: trip.ride_type,
            service_type: trip.service_type,
            distance_km: trip.distance_km,
            total_fare: trip.total_fare,
            base_fare: trip.base_fare,
            vehicle_type: trip.vehicle_type || null,
            vehicle_model: trip.vehicle_model || null,
            vehicle_id: trip.vehicle_id || null,
            fuel_type: trip.fuel_type || null,
            vehicle_number: trip.vehicle_number || null,
            vehicle_brand: trip.vehicle_brand || null,
            vehicle_name: trip.vehicle_name || null,
            transmission_type: trip.transmission_type || null,
            scheduled_start_time: trip.scheduled_start_time || trip.original_scheduled_start_time,
            actual_pickup_time: trip.actual_pickup_time || null,
            user_details: (trip as any).user_details || null,
            driver_details: (trip as any).driver_details || null,
          }
        : null,
      trusted_contacts: trustedContacts || [],
      latitude: enrichedUserData?.current_lat,
      longitude: enrichedUserData?.current_lng,
    };

    if (isNewEvent) {
      // 4. Emit via Socket.io
      const io = getIO();
      // Confirm to the user/driver
      io.to(`${user_type}_${user_id}`).emit('sos_triggered', sosEvent);

      // Notify trip room if applicable
      if (currentTripId) {
        io.to(`trip_${currentTripId}`).emit('sos_triggered', sosEvent);
      }

      // Notify all admins for real-time monitoring
      io.to('admins').emit('admin_sos_alert', enrichedData);

      // 5. Trigger Webhook to Admin Backend
      try {
        await this.sendWebhookWithRetry(
          'SOS_TRIGGERED',
          `${user_type} has triggered an SOS alert!`,
          enrichedData
        );
        logger.info(`SOS webhook sent to Admin Backend for SOS ID: ${sosEvent?.id}`);
      } catch (error) {
        logger.error('Failed to send SOS webhook to Admin Backend after retries:', error);
      }

      // 6. Logic for SMS to trusted contacts (hook)
      const contacts = await SosRepository.getTrustedContacts(user_id, user_type);
      this.sendSmsToContacts(contacts, sosEvent);
    } else {
      // For existing events, we still want to notify admins if they re-trigger
      // Throttled or just send a 'RE-TRIGGERED' event
      try {
        await this.sendWebhookWithRetry(
          'SOS_TRIGGERED',
          `${user_type} HAS RE-TRIGGERED AN ACTIVE SOS!`,
          enrichedData
        );
        logger.info(`Re-triggered SOS webhook sent for SOS ID: ${sosEvent?.id}`);
      } catch (error) {
        logger.error('Failed to send re-triggered SOS webhook:', error);
      }
    }

    return enrichedData;
  }

  static async updateLocation(sos_id: string, latitude: number, longitude: number) {
    logger.info(
      `Received SOS location update: sos_id=${sos_id}, lat=${latitude}, lng=${longitude}`
    );
    await SosRepository.addSosLocation(sos_id, latitude, longitude);

    const updatePayload = {
      sos_id,
      latitude,
      longitude,
      timestamp: new Date().toISOString(),
    };

    // Emit real-time location to any tracking admin/user
    emitToRoom(`sos_${sos_id}`, 'sos_location_update', updatePayload);
    // Also notify general admin room
    emitToRoom('admins', 'admin_sos_location_update', updatePayload);

    // Notify Admin Backend via Webhook
    try {
      await this.sendWebhookWithRetry('SOS_LOCATION_UPDATE', 'SOS location updated', updatePayload);
    } catch (error) {
      logger.error('Failed to send SOS location webhook:', error);
    }
  }

  /**
   * Resolve an alert.
   * - Admins (via the Admin Backend) record the reason, what they did and notes.
   * - The driver/rider who raised it can cancel it from the app.
   */
  static async resolveSos(
    sos_id: string,
    actor: { type: SosActorType; id: string | null },
    details: { reason?: string | null; actions_taken?: string[] | null; resolution_notes?: string | null } = {}
  ) {
    const sosEvent = await SosRepository.findById(sos_id);
    if (!sosEvent) {
      logger.warn(`Attempted to resolve non-existent SOS event: ${sos_id}`);
      throw httpError(404, 'SOS alert not found');
    }
    if (actor.type !== 'admin') {
      if (String(sosEvent.user_id) !== String(actor.id)) {
        throw httpError(403, 'You can only cancel your own SOS alert');
      }
      actor = { ...actor, type: sosEvent.user_type };
    }
    if (sosEvent.status === 'RESOLVED') {
      // The app's own "I'm safe" after an admin already closed it is not an error.
      if (actor.type !== 'admin') return sosEvent;
      const by = await SosRepository.getAdminName(sosEvent.resolved_by).catch(() => null);
      throw httpError(409, by ? `This SOS was already resolved by ${by}` : 'This SOS is already resolved');
    }

    const resolved = await SosRepository.resolveSosEvent(sos_id, {
      resolved_by: actor.id,
      resolved_by_type: actor.type,
      reason: details.reason,
      actions_taken: details.actions_taken,
      resolution_notes: details.resolution_notes,
    });
    if (!resolved) {
      // Someone else resolved it between our read and write.
      if (actor.type !== 'admin') return sosEvent;
      throw httpError(409, 'This SOS is already resolved');
    }

    await safeLog(
      sos_id,
      actor.type,
      actor.id,
      actor.type === 'admin' ? 'RESOLVED' : 'CANCELLED',
      details.resolution_notes || null,
      actor.type === 'admin' ? { reason: details.reason, actions_taken: details.actions_taken || [] } : null
    );

    const resolvedByName = actor.type === 'admin' ? await SosRepository.getAdminName(actor.id).catch(() => null) : null;
    const payload = {
      sos_id,
      resolved_by: actor.id,
      resolved_by_type: actor.type,
      resolved_by_name: resolvedByName,
      reason: resolved.reason,
    };

    // Notify all parties using safe helpers (won't throw if socket not ready)
    emitToAll('sos_resolved', { sos_id });
    emitToRoom('admins', 'admin_sos_resolved', payload);

    // Notify the user/driver via FCM
    try {
      if (sosEvent.user_type === 'driver') {
        const fcmToken = await DriverRepository.getFcmTokenById(sosEvent.user_id);
        if (fcmToken) {
          await DriverNotifications.sosResolved(fcmToken, sos_id);
        }
      } else {
        const fcmToken = await UserRepository.getFcmTokenById(sosEvent.user_id);
        if (fcmToken) {
          await UserNotifications.sosResolved(fcmToken, sos_id);
        }
      }
    } catch (error) {
      logger.error(`Failed to send SOS resolution FCM for SOS ID: ${sos_id}`, error);
    }

    // Notify Admin Backend
    try {
      await this.sendWebhookWithRetry('SOS_RESOLVED', 'SOS alert has been resolved.', payload);
    } catch (error) {
      logger.error('Failed to send SOS resolve webhook:', error);
    }

    return resolved;
  }

  /**
   * An admin takes responsibility for an alert ("I'm handling this").
   * If another admin already has it, pass takeOver=true to take it over.
   */
  static async acknowledgeSos(sos_id: string, adminId: string, takeOver = false) {
    const sosEvent = await SosRepository.findById(sos_id);
    if (!sosEvent) throw httpError(404, 'SOS alert not found');
    if (sosEvent.status === 'RESOLVED') throw httpError(409, 'This SOS is already resolved');

    const previous = sosEvent.acknowledged_by || null;
    if (previous && previous === String(adminId)) return this.getHandling(sos_id);
    if (previous && !takeOver) {
      const name = await SosRepository.getAdminName(previous);
      throw httpError(409, `${name || 'Another admin'} is already handling this SOS`);
    }

    const updated = await SosRepository.acknowledgeSosEvent(sos_id, adminId);
    if (!updated) throw httpError(409, 'This SOS is already resolved');

    await safeLog(sos_id, 'admin', adminId, previous ? 'TAKEN_OVER' : 'ACKNOWLEDGED', null, previous ? { previous_admin_id: previous } : null);
    return this.emitSosUpdate(sos_id);
  }

  /** Add a progress note to an alert's timeline. */
  static async addNote(sos_id: string, adminId: string, note: string) {
    const sosEvent = await SosRepository.findById(sos_id);
    if (!sosEvent) throw httpError(404, 'SOS alert not found');
    await SosRepository.addLog(sos_id, 'admin', adminId, 'NOTE', note);
    return this.emitSosUpdate(sos_id);
  }

  static async getLogs(sos_id: string) {
    const sosEvent = await SosRepository.findById(sos_id);
    if (!sosEvent) throw httpError(404, 'SOS alert not found');
    return SosRepository.getLogs(sos_id);
  }

  /** Who is handling an alert + its timeline. */
  private static async getHandling(sos_id: string) {
    const sosEvent = await SosRepository.findById(sos_id);
    const [acknowledged_by_name, logs] = await Promise.all([
      SosRepository.getAdminName(sosEvent?.acknowledged_by),
      SosRepository.getLogs(sos_id),
    ]);
    return {
      sos_id,
      acknowledged_by: sosEvent?.acknowledged_by || null,
      acknowledged_by_name,
      acknowledged_at: sosEvent?.acknowledged_at || null,
      logs,
    };
  }

  /** Tell every admin screen that an alert's handling changed. */
  private static async emitSosUpdate(sos_id: string) {
    const handling = await this.getHandling(sos_id);
    emitToRoom('admins', 'admin_sos_updated', handling);
    // Don't make the admin wait for webhook retries.
    this.sendWebhookWithRetry('SOS_UPDATED', 'SOS handling updated', handling).catch((error) =>
      logger.error('Failed to send SOS update webhook:', error)
    );
    return handling;
  }

  static async getSosHistory(filters?: { status?: string; user_type?: string; from_date?: string; to_date?: string }, page: number = 1, limit: number = 20) {
    return await SosRepository.findAllSosHistory(filters, page, limit);
  }

  private static async sendWebhookWithRetry(
    eventType: string,
    message: string,
    data: any,
    retries = 3
  ) {
    const url = `${config.adminBackendUrl}/api/webhooks/driver-events`;
    const payload = { eventType, message, data };
    const headers = { 'x-api-key': config.internalServiceApiKey };

    for (let i = 0; i < retries; i++) {
      try {
        await axios.post(url, payload, { headers });
        return;
      } catch (error) {
        if (i === retries - 1) throw error;
        logger.warn(`Webhook attempt ${i + 1} failed, retrying...`);
        await new Promise((resolve) => setTimeout(resolve, 1000 * (i + 1))); // Exponential backoff
      }
    }
  }

  private static async sendSmsToContacts(contacts: any[], sosEvent: any) {
    // Placeholder for actual SMS integration
    logger.info(
      `[SMS STUB] Sending SOS alerts to ${contacts.length} trusted contacts for User ID: ${sosEvent.user_id}`
    );
    contacts.forEach((contact) => {
      logger.info(
        `[SMS STUB] Sending to ${contact.phone}: "Emergency! ${contact.name}, someone you know has triggered an SOS. Track: [link]"`
      );
    });
  }
}
