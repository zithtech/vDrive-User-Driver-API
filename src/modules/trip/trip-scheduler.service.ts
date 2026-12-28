import { query } from '../../shared/database';
import { CancelReason } from '../../enums/trip.enums';
import { logger } from '../../shared/logger';
import { NotificationService } from '../notifications/notification.service';
import { RideWalletRepository } from '../ride-wallet/ride-wallet.repository';
import { CancellationFeeService } from '../finance/cancellation-fee.service';
import { EligibilityService, dispatchFilterSql } from '../finance/eligibility.service';

export const TripSchedulerService = {
  /**
   * Periodically called by cron to handle reminders and unassignments
   */
  async processScheduledRides() {
    try {
      const now = new Date();

      // 1. Fetch upcoming accepted scheduled rides
      const result = await query(
        `SELECT t.*, d.availability->>'status' as driver_status, d.fcm_token 
         FROM trips t
         JOIN drivers d ON t.driver_id = d.id
         WHERE t.booking_type = 'SCHEDULED' 
         AND t.trip_status = 'ACCEPTED'
         AND t.scheduled_start_time > $1::timestamp - INTERVAL '5 minutes'
         AND t.scheduled_start_time < $1::timestamp + INTERVAL '65 minutes'`,
        [now]
      );

      for (const trip of result.rows) {
        const startTime = new Date(trip.scheduled_start_time);
        const diffMinutes = Math.floor((startTime.getTime() - now.getTime()) / 60000);

        // a. 1-hour reminder (even if offline, so they know to come online)
        if (diffMinutes >= 58 && diffMinutes <= 62 && !trip.reminders_sent?.one_hour) {
          const messageId = await NotificationService.sendNotificationToDriver(
            trip.driver_id,
            'Upcoming Trip Reminder',
            `You have a scheduled trip starting in 1 hour at ${trip.pickup_address}. Please ensure you are online soon.`,
            { type: 'SCHEDULED_REMINDER', trip_id: String(trip.trip_id) }
          );

          if (messageId) {
            logger.info(`Successfully sent 1-hour reminder for trip ${trip.trip_id} to driver ${trip.driver_id}`);
            // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
            const { emitToRoom } = require('../../sockets/socket');
            emitToRoom(`driver_${trip.driver_id}`, 'SCHEDULED_REMINDER', { trip_id: trip.trip_id });
            await query(
              'UPDATE trips SET reminders_sent = COALESCE(reminders_sent, \'{}\'::jsonb) || \'{"one_hour": true}\'::jsonb WHERE trip_id = $1',
              [trip.trip_id]
            );
          }
        }

        // b. Start time notification
        if (diffMinutes >= -2 && diffMinutes <= 2 && !trip.reminders_sent?.start_time) {
          const messageId = await NotificationService.sendNotificationToDriver(
            trip.driver_id,
            'Scheduled Ride is Starting Now',
            `Your scheduled trip at ${trip.pickup_address} is starting now.`,
            { type: 'SCHEDULED_RIDE_STARTED', trip_id: String(trip.trip_id) }
          );

          if (messageId) {
            logger.info(`Successfully sent start-time reminder for trip ${trip.trip_id} to driver ${trip.driver_id}`);
            // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
            const { emitToRoom } = require('../../sockets/socket');
            emitToRoom(`driver_${trip.driver_id}`, 'SCHEDULED_RIDE_STARTED', { trip_id: trip.trip_id });
            await query(
              'UPDATE trips SET reminders_sent = COALESCE(reminders_sent, \'{}\'::jsonb) || \'{"start_time": true}\'::jsonb WHERE trip_id = $1',
              [trip.trip_id]
            );
          }
        }
        // a. 30-minute reminder
        if (diffMinutes >= 28 && diffMinutes <= 32 && !trip.reminders_sent?.thirty_min) {
          if (trip.driver_status === 'ONLINE') {
            const messageId = await NotificationService.sendNotificationToDriver(
              trip.driver_id,
              'Upcoming Trip Reminder',
              `You have a scheduled trip starting in 30 minutes at ${trip.pickup_address}.`,
              { type: 'SCHEDULED_REMINDER', trip_id: String(trip.trip_id) }
            );

            if (messageId) {
              logger.info(
                `Successfully sent 30-minute reminder for trip ${trip.trip_id} to driver ${trip.driver_id}`
              );
              // Notify app via socket
              // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
              const { emitToRoom } = require('../../sockets/socket');
              emitToRoom(`driver_${trip.driver_id}`, 'SCHEDULED_REMINDER', {
                trip_id: trip.trip_id,
              });

              await query(
                'UPDATE trips SET reminders_sent = reminders_sent || \'{"thirty_min": true}\'::jsonb WHERE trip_id = $1',
                [trip.trip_id]
              );
            }
          } else {
            logger.info(
              `Skipping 30-minute reminder for trip ${trip.trip_id} as driver ${trip.driver_id} is OFFLINE.`
            );
          }
        }

        // b. 10-minute check & auto-unassign
        if (diffMinutes >= 8 && diffMinutes <= 12 && !trip.reminders_sent?.ten_min) {
          if (trip.driver_status === 'OFFLINE') {
            // Unassign
            logger.warn(
              `Auto-unassigning trip ${trip.trip_id} because driver ${trip.driver_id} is OFFLINE 10 mins before start.`
            );

            await query(
              "UPDATE trips SET trip_status = 'REQUESTED', driver_id = NULL, reminders_sent = reminders_sent || '{\"ten_min\": true}'::jsonb, updated_at = NOW() WHERE trip_id = $1",
              [trip.trip_id]
            );

            await NotificationService.sendNotificationToDriver(
              trip.driver_id,
              'Trip Unassigned',
              'You were offline 10 minutes before a scheduled trip, so it has been unassigned.',
              { type: 'TRIP_UNASSIGNED', trip_id: String(trip.trip_id) }
            );

            // Notify app via socket
            // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
            const { emitToRoom } = require('../../sockets/socket');
            emitToRoom(`driver_${trip.driver_id}`, 'TRIP_REMOVED', { tripId: trip.trip_id });
          } else {
            // Just a 10-minute reminder if they are online
            const messageId = await NotificationService.sendNotificationToDriver(
              trip.driver_id,
              'Final Trip Reminder',
              `Your scheduled trip starts in 10 minutes. Please head to ${trip.pickup_address}.`,
              { type: 'SCHEDULED_REMINDER', trip_id: String(trip.trip_id) }
            );

            if (messageId) {
              logger.info(
                `Successfully sent 10-minute reminder for trip ${trip.trip_id} to driver ${trip.driver_id}`
              );
              // Notify app via socket
              // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
              const { emitToRoom } = require('../../sockets/socket');
              emitToRoom(`driver_${trip.driver_id}`, 'SCHEDULED_REMINDER', {
                trip_id: trip.trip_id,
              });

              await query(
                'UPDATE trips SET reminders_sent = reminders_sent || \'{"ten_min": true}\'::jsonb WHERE trip_id = $1',
                [trip.trip_id]
              );
            }
          }
        }
      }

      // 2. Fetch upcoming scheduled rides for User Reminders
      const userRemindersResult = await query(
        `SELECT t.*, u.fcm_token as user_fcm_token, u.phone_number as user_phone
         FROM trips t
         JOIN users u ON t.user_id = u.id
         WHERE t.booking_type = 'SCHEDULED' 
         AND t.trip_status IN ('REQUESTED', 'ACCEPTED')
         AND t.scheduled_start_time > $1::timestamp
         AND t.scheduled_start_time < $1::timestamp + INTERVAL '125 minutes'`,
        [now]
      );

      for (const trip of userRemindersResult.rows) {
        const startTime = new Date(trip.scheduled_start_time);
        const diffMinutes = Math.floor((startTime.getTime() - now.getTime()) / 60000);

        let reminderKey = '';
        let title = 'Upcoming Ride Reminder';
        let body = '';
        let isWakeup = false;

        if (diffMinutes >= 118 && diffMinutes <= 122 && !trip.user_reminders_sent?.two_hour) {
          reminderKey = 'two_hour';
          body = `Your scheduled ride at ${trip.pickup_address} will start in 2 hours.`;
        } else if (diffMinutes >= 58 && diffMinutes <= 62 && !trip.user_reminders_sent?.one_hour) {
          reminderKey = 'one_hour';
          body = `Your scheduled ride at ${trip.pickup_address} will start in 1 hour.`;
        } else if (diffMinutes >= 43 && diffMinutes <= 47 && !trip.user_reminders_sent?.wakeup_45) {
          reminderKey = 'wakeup_45';
          title = 'Wakeup Call ⏰';
          body = `Your scheduled ride starts in 45 minutes! Please be ready.`;
          isWakeup = true;
        } else if (diffMinutes >= 28 && diffMinutes <= 32 && !trip.user_reminders_sent?.thirty_min) {
          reminderKey = 'thirty_min';
          body = `Your scheduled ride starts in 30 minutes. Be ready at ${trip.pickup_address}.`;
        }

        if (reminderKey) {
          if (trip.user_fcm_token) {
            await NotificationService.sendNotification(
              trip.user_fcm_token,
              title,
              body,
              { type: isWakeup ? 'WAKEUP_CALL' : 'SCHEDULED_REMINDER', trip_id: String(trip.trip_id) }
            );
          }

          if (isWakeup && trip.user_phone) {
            // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
            const { TwilioService } = require('../notifications/twilio.service');
            await TwilioService.placeWakeupCall(trip.user_phone, `This is a wakeup call from T2Drive. Your scheduled ride starts in 45 minutes at ${trip.pickup_address}`);
          }

          logger.info(`Successfully sent ${reminderKey} reminder for trip ${trip.trip_id} to user ${trip.user_id}`);

          await query(
            `UPDATE trips SET user_reminders_sent = COALESCE(user_reminders_sent, '{}'::jsonb) || '{"${reminderKey}": true}'::jsonb WHERE trip_id = $1`,
            [trip.trip_id]
          );
        }
      }
    } catch (error: any) {
      logger.error(`Error in processScheduledRides: ${error.message}`);
    }
  },

  /**
   * Broadcasts REQUESTED scheduled rides starting soon to ONLINE drivers
   */
  async broadcastUpcomingScheduledRides() {
    try {
      const now = new Date();

      // 1. Fetch scheduled rides starting in < 20 minutes that are still REQUESTED
      const result = await query(
        `SELECT t.*, u.full_name as passenger_name 
                 FROM trips t
                 LEFT JOIN users u ON t.user_id = u.id
                 WHERE t.booking_type = 'SCHEDULED' 
                 AND t.trip_status = 'REQUESTED'
                 AND t.scheduled_start_time > $1::timestamp
                 AND t.scheduled_start_time < $1::timestamp + INTERVAL '20 minutes'
                 AND (t.last_broadcast_at IS NULL OR t.last_broadcast_at < $1::timestamp - INTERVAL '10 minutes')`,
        [now]
      );

      if (result.rows.length === 0) return;

      const walletConfig = await RideWalletRepository.getConfig();
      const minRequiredBalance = Math.max(Number(walletConfig.min_required_balance ?? 1), 0.01);
      const gate = await EligibilityService.dispatchGate();

      // Fetch UNIQUE fcm_tokens for active drivers with sufficient Ride Wallet balance (no subscription tier gating)
      const eligibleDrivers = await query(
        `SELECT DISTINCT d.fcm_token
         FROM drivers d
         JOIN driver_ride_wallets drw ON d.id = drw.driver_id
         WHERE d.status = 'active'
           AND d.onboarding_status IN ('ACTIVE', 'ONBOARDING_COMPLETED', 'DOCUMENTS_APPROVED', 'DOCUMENTS_VERIFIED', 'SUBSCRIPTION_ACTIVE')
           AND drw.available_balance > 0
           AND drw.available_balance >= $1
           AND d.fcm_token IS NOT NULL
           ${dispatchFilterSql(gate, 2, 3)}`,
        [minRequiredBalance, gate.blockPenalties, gate.minMainBalancePaise]
      );

      for (const trip of result.rows) {
        let broadcastSuccess = false;
        const allowedDrivers = eligibleDrivers.rows;

        for (const driver of allowedDrivers) {
          const messageId = await NotificationService.sendNotification(
            driver.fcm_token,
            'New Scheduled Ride Request',
            `A scheduled ride is starting soon at ${trip.pickup_address}.`,
            {
              type: 'ride_request',
              trip_id: String(trip.trip_id || ''),
              pickup_address: String(trip.pickup_address || ''),
              drop_address: String(trip.drop_address || ''),
              total_fare: trip.total_fare?.toString() || '--',
              distance_km: trip.distance_km?.toString() || '--',
              trip_duration_minutes: trip.trip_duration_minutes?.toString() || '--',
              ride_type: String(trip.ride_type || ''),
              booking_type: String(trip.booking_type || ''),
              scheduled_start_time:
                trip.scheduled_start_time instanceof Date
                  ? trip.scheduled_start_time.toISOString()
                  : String(trip.scheduled_start_time || ''),
            }
          );
          if (messageId) broadcastSuccess = true;
        }

        if (broadcastSuccess) {
          logger.info(
            `📡 Broadcasted "Starting Soon" for trip ${trip.trip_id} to ${eligibleDrivers.rows.length} drivers.`
          );
          await query('UPDATE trips SET last_broadcast_at = NOW() WHERE trip_id = $1', [
            trip.trip_id,
          ]);
        }
      }
    } catch (error: any) {
      logger.error(`Error in broadcastUpcomingScheduledRides: ${error.message}`);
    }
  },

  /**
   * Immediately broadcasts a NEWly created scheduled ride to all eligible drivers
   */
  async broadcastNewScheduledRide(trip: any, io?: any) {
    try {
      const walletConfig = await RideWalletRepository.getConfig();
      const minRequiredBalance = Math.max(Number(walletConfig.min_required_balance ?? 1), 0.01);
      const gate = await EligibilityService.dispatchGate();

      // Fetch UNIQUE fcm_tokens for active drivers with sufficient Ride Wallet balance (no subscription tier gating)
      const eligibleDrivers = await query(
        `SELECT DISTINCT d.fcm_token, d.id as driver_id
         FROM drivers d
         JOIN driver_ride_wallets drw ON d.id = drw.driver_id
         WHERE d.status = 'active'
           AND d.onboarding_status IN ('ACTIVE', 'ONBOARDING_COMPLETED', 'DOCUMENTS_APPROVED', 'DOCUMENTS_VERIFIED', 'SUBSCRIPTION_ACTIVE')
           AND drw.available_balance > 0
           AND drw.available_balance >= $1
           AND d.fcm_token IS NOT NULL
           ${dispatchFilterSql(gate, 2, 3)}`,
        [minRequiredBalance, gate.blockPenalties, gate.minMainBalancePaise]
      );

      const startTimeStr =
        trip.scheduled_start_time instanceof Date
          ? trip.scheduled_start_time.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
          : String(trip.scheduled_start_time || '');

      const allowedDrivers = eligibleDrivers.rows;

      for (const driver of allowedDrivers) {
        await NotificationService.sendNotification(
          driver.fcm_token,
          'New Scheduled Ride Available',
          `A new scheduled ride is available for ${startTimeStr}. Pickup: ${trip.pickup_address}`,
          {
            type: 'SCHEDULED_RIDE_CREATED',
            trip_id: String(trip.trip_id || ''),
            pickup_address: String(trip.pickup_address || ''),
            drop_address: String(trip.drop_address || ''),
            total_fare: trip.total_fare?.toString() || '--',
            distance_km: trip.distance_km?.toString() || '--',
            trip_duration_minutes: trip.trip_duration_minutes?.toString() || '--',
            ride_type: String(trip.ride_type || ''),
            booking_type: String(trip.booking_type || ''),
            scheduled_start_time:
              trip.scheduled_start_time instanceof Date
                ? trip.scheduled_start_time.toISOString()
                : String(trip.scheduled_start_time || ''),
          }
        );
      }

      // 📍 REAL-TIME: Broadcast via Sockets if io is provided
      if (io) {
        logger.info(`📡 Broadcasting NEW_SCHEDULED_RIDE via Sockets for trip ${trip.trip_id} to ${allowedDrivers.length} drivers`);
        for (const driver of allowedDrivers) {
          if (driver.driver_id) {
            io.to(`driver_${driver.driver_id}`).emit('NEW_SCHEDULED_RIDE', { trip });
          }
        }
      }
    } catch (error: any) {
      logger.error(`Error in broadcastNewScheduledRide: ${error.message}`);
    }
  },

  /**
   * Auto-cancels scheduled rides that are in REQUESTED state and 
   * their scheduled_start_time + 10 minutes grace period has passed.
   */
  async autoCancelOverdueScheduledRides() {
    try {
      // Find trips that started more than 10 minutes ago and are still REQUESTED
      const result = await query(
        `UPDATE trips 
         SET trip_status = 'CANCELLED', updated_at = NOW()
         WHERE booking_type = 'SCHEDULED' 
         AND trip_status = 'REQUESTED' 
         AND scheduled_start_time < NOW() - INTERVAL '10 minutes'
         RETURNING trip_id, user_id`
      );

      for (const trip of result.rows) {
        logger.info(`Auto-cancelled scheduled trip ${trip.trip_id} as start time + grace period passed without driver assignment.`);

        // Record for the fee engine: a system cancellation never charges anyone.
        await CancellationFeeService.recordSafely({
          tripId: trip.trip_id,
          userId: trip.user_id,
          previousStatus: 'REQUESTED',
          cancelledBy: 'SYSTEM',
          cancelReason: 'NO_DRIVER_AVAILABLE',
          tripCancelled: true,
          idempotencyKey: `cancel:${trip.trip_id}`,
        });

        // Notify User
        const userQuery = await query('SELECT fcm_token FROM users WHERE id = $1', [trip.user_id]);
        if (userQuery.rows.length > 0 && userQuery.rows[0].fcm_token) {
          await NotificationService.sendNotification(
            userQuery.rows[0].fcm_token,
            'Ride Cancelled',
            'Your scheduled ride was automatically cancelled as no driver was available.',
            { type: 'TRIP_CANCELLED', trip_id: String(trip.trip_id) }
          );
        }

        // Emit Socket event
        // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
        const { emitToRoom } = require('../../sockets/socket');
        emitToRoom(`user_${trip.user_id}`, 'TRIP_CANCELLED', { trip_id: trip.trip_id, reason: 'NO_DRIVER_AVAILABLE' });

        // Insert into TripChanges for history
        await query(
          `INSERT INTO trip_changes (trip_id, change_type, change_by, old_value, new_value, notes, created_at)
             VALUES ($1, 'CANCELLED', 'SYSTEM', 'REQUESTED', 'CANCELLED', 'Auto cancelled: start time + 10 mins passed without driver', NOW())`,
          [trip.trip_id]
        );
      }
    } catch (error: any) {
      logger.error(`Error in autoCancelOverdueScheduledRides: ${error.message}`);
    }
  },

  /**
   * Handles driver no-shows (Driver accepted but didn't start ride within 15 min of scheduled_start_time).
   * Penalizes the driver, and either auto-assigns (re-broadcasts) or fully cancels.
   */
  async autoCancelDriverNoShowRides() {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
      const { TripRepository } = require('./trip.repository');
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
      const { DriverService } = require('../drivers/driver.service');
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
      const { emitToRoom, getIO } = require('../../sockets/socket');
      
      // Find trips accepted but not started 15 mins past start time
      const result = await query(
        `SELECT t.* 
         FROM trips t
         WHERE t.booking_type = 'SCHEDULED' 
         AND t.trip_status IN ('ACCEPTED', 'ARRIVING', 'ARRIVED', 'ASSIGNED') 
         AND t.scheduled_start_time < NOW() - INTERVAL '15 minutes'`
      );

      for (const trip of result.rows) {
        logger.warn(`Driver ${trip.driver_id} no-show for trip ${trip.trip_id}. Scheduled time passed by 15+ mins.`);

        // 1. Penalize Driver (Rating - 0.1, min 1.0)
        if (trip.driver_id) {
          // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
          const { TripTransactionService } = require('../triptransactions/triptransaction.service');
          // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
          const { ActorType, TripEventType } = require('../../enums/triptransaction.enums');

          // Log to trip_transactions so the driver sees this in their history as a penalty
          await TripTransactionService.logEvent({
            trip_id: trip.trip_id,
            event_type: TripEventType.TripCancelled,
            actor_type: ActorType.Driver, // Logged against the driver
            actor_id: trip.driver_id,
            currentSnapshot: trip,
            notes: 'Driver did not start the scheduled ride on time (No-Show).',
            metadata: { cancel_reason: 'DRIVER_NO_SHOW' },
          });

          await query(
            `UPDATE drivers SET rating = GREATEST(1.0, rating - 0.1) WHERE id = $1`,
            [trip.driver_id]
          );
          
          // Notify driver of penalty
          const driverQuery = await query('SELECT fcm_token FROM drivers WHERE id = $1', [trip.driver_id]);
          if (driverQuery.rows.length > 0 && driverQuery.rows[0].fcm_token) {
            await NotificationService.sendNotification(
              driverQuery.rows[0].fcm_token,
              'Ride Unassigned & Penalty Applied',
              'You did not start the scheduled ride on time. The ride has been unassigned and your rating was slightly penalized.',
              { type: 'TRIP_UNASSIGNED', trip_id: String(trip.trip_id) }
            );
          }
          
          emitToRoom(`driver_${trip.driver_id}`, 'TRIP_REMOVED', { tripId: trip.trip_id });
        }

        const redispatchCount = trip.re_dispatch_count || 0;
        const MAX_REDISPATCH = 2; // User requested 2 times broadcast to all drivers

        if (redispatchCount < MAX_REDISPATCH) {
          // 2. Re-dispatch logic: Reset trip and broadcast to nearby online drivers
          logger.info(`Re-dispatching trip ${trip.trip_id} (Attempt ${redispatchCount + 1}/${MAX_REDISPATCH})`);
          
          // Reset for Redispatch
          const resetTrip = await TripRepository.resetForRedispatch(trip.trip_id, trip.driver_id);

          // CRITICAL PRODUCTION FIX: Advance scheduled_start_time so the `autoCancelOverdueScheduledRides`
          // cron job doesn't instantly cancel this re-dispatched ride (since it looks for REQUESTED rides older than 10 mins).
          await query(
            `UPDATE trips SET scheduled_start_time = NOW() + INTERVAL '10 minutes' WHERE trip_id = $1`,
            [trip.trip_id]
          );

          // Notify User
          const userQuery = await query('SELECT fcm_token FROM users WHERE id = $1', [trip.user_id]);
          if (userQuery.rows.length > 0 && userQuery.rows[0].fcm_token) {
            await NotificationService.sendNotification(
              userQuery.rows[0].fcm_token,
              'Finding Another Driver',
              'Your scheduled driver did not show up. We are looking for another driver nearby.',
              { type: 'RIDE_REASSIGNING', trip_id: String(trip.trip_id) }
            );
          }
          
          emitToRoom(`user_${trip.user_id}`, 'RIDE_REASSIGNING', { tripId: trip.trip_id, reDispatchCount: redispatchCount + 1 });

          // Broadcast to nearby online drivers (acting like a live request now)
          const rejectedDriverIds = resetTrip.rejected_drivers || [];
          const nearbyDrivers = await DriverService.getAvailableDrivers(
            Number(resetTrip.pickup_lng),
            Number(resetTrip.pickup_lat),
            Number(process.env.SEARCH_RADIUS || 5000),
            resetTrip.vehicle_type,
            resetTrip.ride_type,
            resetTrip.service_type,
            rejectedDriverIds
          );

          for (const driver of nearbyDrivers) {
            if (driver.fcm_token) {
              await NotificationService.sendNotification(
                driver.fcm_token,
                'New Ride Request',
                `A new ride request is available at ${resetTrip.pickup_address}.`,
                { type: 'ride_request', trip_id: String(trip.trip_id) }
              );
            }
          }
          
          const io = getIO();
          io.emit('NEW_TRIP_REQUEST', { trip: resetTrip });
        } else {
          // 3. Fully cancel the trip because max re-dispatch reached
          logger.info(`Max re-dispatch reached for trip ${trip.trip_id}. Fully cancelling.`);
          
          await query(
            // cancel_reason must be a CancelReason value: 'DRIVER_NO_SHOW' is not one, so the update failed
            // and the trip was never cancelled. NO_SHOW + cancel_by SYSTEM (notes say it was the driver).
            `UPDATE trips SET trip_status = 'CANCELLED', cancel_reason = $2, cancel_by = 'SYSTEM', updated_at = NOW() WHERE trip_id = $1`,
            [trip.trip_id, CancelReason.NO_SHOW]
          );

          await query(
            `INSERT INTO trip_changes (trip_id, change_type, change_by, old_value, new_value, notes, created_at)
             VALUES ($1, 'CANCELLED', 'SYSTEM', $2, 'CANCELLED', 'Auto cancelled: driver no-show and max redispatch reached', NOW())`,
            [trip.trip_id, trip.trip_status]
          );

          await CancellationFeeService.recordSafely({
            tripId: trip.trip_id,
            userId: trip.user_id,
            driverId: trip.driver_id,
            previousStatus: String(trip.trip_status),
            cancelledBy: 'SYSTEM',
            cancelReason: CancelReason.NO_SHOW,
            acceptedAt: trip.assigned_at,
            tripCancelled: true,
            idempotencyKey: `cancel:${trip.trip_id}`,
          });

          // Notify User
          const userQuery = await query('SELECT fcm_token FROM users WHERE id = $1', [trip.user_id]);
          if (userQuery.rows.length > 0 && userQuery.rows[0].fcm_token) {
            await NotificationService.sendNotification(
              userQuery.rows[0].fcm_token,
              'Ride Cancelled',
              'Unfortunately, we could not find a driver for your scheduled ride. The ride has been cancelled.',
              { type: 'TRIP_CANCELLED', trip_id: String(trip.trip_id) }
            );
          }
          
          emitToRoom(`user_${trip.user_id}`, 'TRIP_CANCELLED', { trip_id: trip.trip_id, reason: 'DRIVER_NO_SHOW' });
        }
      }
    } catch (error: any) {
      logger.error(`Error in autoCancelDriverNoShowRides: ${error.message}`);
    }
  },
};
