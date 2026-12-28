import { Server } from 'socket.io';
import { logger } from './logger';
import { getPubClient, getSubClient, getRedisClient } from './redis';

/**
 * Backend ↔ backend event bus over Redis pub/sub.
 *
 * Replaces the old `socket.io-client` bridge to admin-BE's `/internal` namespace.
 *  - `user_be:to_admin`  : user-BE  publishes  → admin-BE subscribes (this file)
 *  - `admin_be:to_user`  : admin-BE publishes  → user-BE  subscribes (this file)
 *
 * Messages are enveloped as { event, data, ts }. Plain pub/sub is fire-and-forget
 * (at-most-once) — at parity with the socket bridge it replaces.
 */
export const CHANNEL_TO_ADMIN = 'user_be:to_admin';
export const CHANNEL_TO_USER = 'admin_be:to_user';

interface BusMessage {
  event: string;
  data: any;
  ts: number;
}

/**
 * Publish an event to the admin backend. Drop-in replacement for the old
 * socket-based notifyAdmin(event, data) — same signature, same call sites.
 */
export const notifyAdmin = (event: string, data: unknown): void => {
  try {
    const payload: BusMessage = { event, data, ts: Date.now() };
    // PUBLISH on the dedicated pub client (publishing does not switch a
    // connection into subscriber mode — only SUBSCRIBE does).
    getPubClient().publish(CHANNEL_TO_ADMIN, JSON.stringify(payload));
  } catch (err) {
    logger.error(`[bus] Failed to publish '${event}' to admin backend:`, err);
  }
};

/**
 * Subscribe to events coming FROM the admin backend and forward them to the
 * relevant driver/user/support rooms. Reproduces the handlers that used to live
 * in connectToAdminBackend() (sockets/admin-socket.service.ts).
 */
export const initAdminEventSubscriber = (io: Server): void => {
  let sub;
  try {
    sub = getSubClient();
  } catch (err) {
    logger.error('[bus] Cannot init admin event subscriber — Redis subClient unavailable:', err);
    return;
  }

  sub.subscribe(CHANNEL_TO_USER, (err) => {
    if (err) {
      logger.error(`[bus] Failed to subscribe to ${CHANNEL_TO_USER}:`, err.message);
      return;
    }
    logger.info(`✅ [bus] Subscribed to ${CHANNEL_TO_USER} (events from admin backend)`);
  });

  sub.on('message', (channel, raw) => {
    if (channel !== CHANNEL_TO_USER) return;

    let msg: BusMessage;
    try {
      msg = JSON.parse(raw);
    } catch {
      logger.error(`[bus] Dropping malformed message on ${channel}: ${raw}`);
      return;
    }

    // Fire and forget; handler errors are logged, never thrown out of the listener.
    void dispatchToUser(io, msg.event, msg.data).catch((err) =>
      logger.error(`[bus] Error dispatching '${msg.event}' from admin backend:`, err)
    );
  });
};

const dispatchToUser = async (io: Server, event: string, data: any): Promise<void> => {
  switch (event) {
    case 'FORCE_DRIVER_OFFLINE': {
      // An admin took the driver offline (or suspended/blocked them). Admin-BE has already refused
      // drivers on a ride; check again here, since the ride state may have changed in between.
      const { driverId, reason } = data || {};
      if (!driverId) break;
      try {
        const rideStatus = await getRedisClient().hget(`driver_info:${driverId}`, 'ride_status');
        if (rideStatus === 'ON_RIDE' || rideStatus === 'ARRIVING_PICKUP') {
          logger.warn(`[bus] FORCE_DRIVER_OFFLINE skipped for ${driverId}: driver is ${rideStatus}`);
          break;
        }
        // Loaded on demand: the driver service imports this module, so a static import would be circular.
        const { DriverService } = await import('../modules/drivers/driver.service');
        await DriverService.goOffline(driverId);
        io.to(`driver_${driverId}`).emit('FORCE_OFFLINE', {
          reason: reason || null,
          timestamp: new Date().toISOString(),
        });
        logger.info(`[bus] Driver ${driverId} taken offline by an admin`);
      } catch (err: any) {
        logger.error(`[bus] FORCE_DRIVER_OFFLINE failed for ${driverId}: ${err?.message || err}`);
      }
      break;
    }

    case 'ACCOUNT_STATUS_UPDATE': {
      const { driverId, status, onboarding_status, kyc_status, reason } = data || {};
      if (driverId) {
        io.to(`driver_${driverId}`).emit('ACCOUNT_STATUS_UPDATE', {
          status,
          onboarding_status,
          kyc_status,
          reason,
          timestamp: new Date().toISOString(),
        });
      }
      break;
    }

    case 'RIDER_ACCOUNT_STATUS_UPDATE': {
      // An admin changed a rider's account status. The app re-checks its session on this; booking
      // is refused server-side either way (see TripService.createTrip).
      const { userId, status, reason } = data || {};
      if (userId) {
        io.to(`user_${userId}`).emit('ACCOUNT_STATUS_UPDATE', {
          status,
          reason: reason || null,
          timestamp: new Date().toISOString(),
        });
      }
      break;
    }

    case 'DRIVER_ONBOARDING_STATUS_CHANGED': {
      const { driverId, decision, onboarding_status, account_status, sessionId, finalScore } = data || {};
      if (driverId) {
        io.to(`driver_${driverId}`).emit('DRIVER_ONBOARDING_STATUS_CHANGED', {
          decision,
          onboarding_status,
          account_status,
          sessionId,
          finalScore,
          timestamp: new Date().toISOString(),
        });

        if (decision === 'APPROVED') {
          io.to(`driver_${driverId}`).emit('ACCOUNT_STATUS_UPDATE', {
            status: account_status || 'active',
            onboarding_status: onboarding_status || 'ONBOARDING_COMPLETED',
            kyc_status: 'VERIFIED',
            reason: 'Driving Test Approved',
            timestamp: new Date().toISOString(),
          });
          try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
            const { NotificationService } = require('../modules/notifications/notification.service');
            await NotificationService.sendNotificationToDriver(
              driverId,
              'Congratulations! Account Activated',
              'All verification stages including your driving test are approved. You can now go online and start earning.',
              {
                type: 'ACCOUNT_APPROVED',
                onboarding_status: onboarding_status || 'ONBOARDING_COMPLETED',
                sessionId,
              }
            );
          } catch (err: any) {
            logger.error(`[bus] Failed activation push for ${driverId}: ${err?.message}`);
          }
          try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
            const { EmailService } = require('../modules/email/email.service');
            await EmailService.sendDriverWelcomeEmailIfVerified(driverId);
          } catch (err: any) {
            logger.error(`[bus] Failed welcome email for ${driverId}: ${err?.message}`);
          }
        } else if (decision === 'RETEST_REQUESTED') {
          try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
            const { NotificationService } = require('../modules/notifications/notification.service');
            await NotificationService.sendNotificationToDriver(
              driverId,
              'Driving Test Retest Required',
              'Your driving assessment needs a retest. Open the app to retry and complete your verification.',
              {
                type: 'DRIVING_TEST_RETEST_REQUIRED',
                onboarding_status: onboarding_status || 'DRIVING_TEST_RETEST_REQUIRED',
                sessionId,
              }
            );
          } catch (err: any) {
            logger.error(`[bus] Failed retest push for ${driverId}: ${err?.message}`);
          }
        }
      }
      break;
    }

    case 'DOCUMENT_STATUS_UPDATE': {
      const { driverId, documentId, status, reason } = data || {};
      if (driverId) {
        io.to(`driver_${driverId}`).emit('DOCUMENT_STATUS_UPDATE', {
          documentId,
          status,
          reason,
          timestamp: new Date().toISOString(),
        });

        // Trigger Push Notification / KYC sync
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
          const { DriverDocumentsService } = require('../modules/drivers/driver-documents.service');
          await DriverDocumentsService.syncKYCStatus(driverId);
        } catch (err: any) {
          logger.error(`Failed to sync KYC status for document update: ${err.message}`);
        }
      }
      break;
    }

    case 'PLAN_ELIGIBILITY_UPDATE': {
      const { driverId, eligibility } = data || {};
      if (driverId) {
        io.to(`driver_${driverId}`).emit('PLAN_ELIGIBILITY_UPDATE', {
          eligibility,
          timestamp: new Date().toISOString(),
        });
        
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
          const { NotificationService } = require('../modules/notifications/notification.service');
          const planNames = [];
          if (eligibility?.premium) planNames.push('Premium');
          if (eligibility?.elite) planNames.push('Elite');
          
          if (planNames.length > 0) {
            await NotificationService.sendNotificationToDriver(
              driverId,
              'Subscription Update',
              `Admin has granted you access to ${planNames.join(' & ')} plan(s).`,
              { type: 'PLAN_ELIGIBILITY_UPDATE' }
            );
          }
        } catch (err: any) {
          logger.error(`Failed to send push notification for PLAN_ELIGIBILITY_UPDATE: ${err.message}`);
        }
      }
      break;
    }

    case 'broadcast_to_users':
      io.emit('announcement', data);
      break;

    case 'SUPPORT_MESSAGE_FROM_ADMIN':
      await handleSupportMessageFromAdmin(io, data);
      break;

    case 'TICKET_RESOLVED': {
      const ticketId = data?.ticketId;
      logger.info(`Ticket resolved, switching driver back to AI: ${ticketId}`);
      io.to(`support_ticket_${ticketId}`).emit('SWITCH_TO_AI', { ticketId });
      break;
    }

    case 'KYC_CALL_ACCEPTED': {
      const { driverId, sessionId } = data || {};
      logger.info(`[bus] Forwarding KYC_CALL_ACCEPTED to driver_${driverId} & kyc_session_${sessionId}`);
      if (driverId) {
        io.to(`driver_${driverId}`).to(`kyc_${driverId}`).emit('KYC_CALL_ACCEPTED', data);
      }
      if (sessionId) {
        io.to(`kyc_session_${sessionId}`).emit('KYC_CALL_ACCEPTED', data);
      }
      break;
    }

    case 'KYC_QUEUE_UPDATE': {
      const { driverId, sessionId } = data || {};
      if (driverId) {
        io.to(`driver_${driverId}`).to(`kyc_${driverId}`).emit('KYC_QUEUE_UPDATE', data);
      }
      if (sessionId) {
        io.to(`kyc_session_${sessionId}`).emit('KYC_QUEUE_UPDATE', data);
      }
      break;
    }

    case 'KYC_ADMIN_PROMPT': {
      const { driverId, sessionId } = data || {};
      if (driverId) {
        io.to(`driver_${driverId}`).to(`kyc_${driverId}`).emit('KYC_ADMIN_PROMPT', data);
      }
      if (sessionId) {
        io.to(`kyc_session_${sessionId}`).emit('KYC_ADMIN_PROMPT', data);
      }
      break;
    }

    case 'KYC_RESULT': {
      const { driverId, sessionId } = data || {};
      logger.info(`[bus] Forwarding KYC_RESULT to driver_${driverId}`);
      if (driverId) {
        io.to(`driver_${driverId}`).to(`kyc_${driverId}`).emit('KYC_RESULT', data);
      }
      if (sessionId) {
        io.to(`kyc_session_${sessionId}`).emit('KYC_RESULT', data);
      }
      break;
    }

    case 'KYC_ADMIN_DISCONNECTED': {
      const { driverId, sessionId } = data || {};
      if (driverId) {
        io.to(`driver_${driverId}`).to(`kyc_${driverId}`).emit('KYC_ADMIN_DISCONNECTED', data);
      }
      if (sessionId) {
        io.to(`kyc_session_${sessionId}`).emit('KYC_ADMIN_DISCONNECTED', data);
      }
      break;
    }

    default:
      logger.warn(`[bus] Unhandled event from admin backend: '${event}'`);
  }
};

// Preserves the exact behaviour of the previous adminSocket SUPPORT_MESSAGE_FROM_ADMIN handler.
const handleSupportMessageFromAdmin = async (io: Server, data: any): Promise<void> => {
  const room = `support_ticket_${data?.ticketId}`;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
    const { SupportService } = require('../modules/support/support.service');

    // Driver ticket first, then user ticket
    let ticket = await SupportService.getTicketById(data.ticketId);
    let newMessage;

    if (ticket) {
      newMessage = await SupportService.saveMessage({
        ticket_id: data.ticketId,
        sender_id: data.senderId,
        sender_type: 'admin',
        message: data.message,
      });
    } else {
      ticket = await SupportService.getUserTicketById(data.ticketId);
      if (ticket) {
        newMessage = await SupportService.saveUserMessage({
          ticket_id: data.ticketId,
          sender_id: data.senderId,
          sender_type: 'admin',
          message: data.message,
        });
      }
    }

    if (newMessage) {
      io.to(room).emit('receiveSupportMessage', newMessage);
    } else {
      logger.error(`Ticket not found for ID: ${data.ticketId}`);
      // Fallback emit if ticket not found
      io.to(room).emit('receiveSupportMessage', {
        ...data,
        sender_type: 'admin',
        sender_id: data.senderId,
        ticket_id: data.ticketId,
        id: Date.now().toString(),
        created_at: new Date().toISOString(),
      });
    }
  } catch (err) {
    logger.error(`Failed to handle admin support message: ${err}`);
  }
};
