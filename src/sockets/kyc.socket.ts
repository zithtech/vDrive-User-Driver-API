import { Server, Socket } from 'socket.io';
import { logger } from '../shared/logger';
import { notifyAdmin } from '../shared/eventBus';
import { KycService } from '../modules/kyc/kyc.service';

export default function registerKycSocket(io: Server, socket: any) {
  // Explicitly join KYC session rooms
  socket.on('JOIN_KYC_SESSION', (data: { sessionId?: string; driverId?: string }) => {
    const driverId = data?.driverId || socket.driverId;
    const sessionId = data?.sessionId;
    if (driverId) {
      const cleanDriverId = String(driverId);
      socket.driverId = cleanDriverId;
      socket.join(`driver_${cleanDriverId}`);
      socket.join(`kyc_${cleanDriverId}`);
      logger.info(`📹 [KYC Socket] Socket ${socket.id} joined rooms: driver_${cleanDriverId} & kyc_${cleanDriverId}`);
    }
    if (sessionId) {
      socket.join(`kyc_session_${sessionId}`);
      logger.info(`📹 [KYC Socket] Socket ${socket.id} joined room: kyc_session_${sessionId}`);
    }
  });

  // Driver requests video KYC verification via socket
  socket.on('KYC_REQUEST_VIDEO', async (data: { driverId: string; location?: { latitude: number; longitude: number } }) => {
    try {
      const driverId = data?.driverId || socket.driverId;
      if (!driverId) {
        socket.emit('KYC_ERROR', { message: 'Driver ID required for Video KYC' });
        return;
      }

      logger.info(`📹 [KYC Socket] Driver ${driverId} requested Video KYC`);
      const result = await KycService.requestKyc(driverId, data?.location);
      socket.emit('KYC_REQUEST_SUCCESS', result);
    } catch (err: any) {
      logger.error(`[KYC Socket] Error in KYC_REQUEST_VIDEO: ${err.message}`);
      socket.emit('KYC_ERROR', { message: err.message || 'Failed to request Video KYC' });
    }
  });

  // Driver auto-retries KYC call after 2-minute wait (Attempt 2)
  socket.on('KYC_RETRY_REQUEST', async (data: { sessionId: string; driverId?: string }) => {
    try {
      const { sessionId } = data || {};
      const driverId = data?.driverId || socket.driverId;
      logger.info(`🔄 [KYC Socket] Driver ${driverId} retry request for session ${sessionId}`);
      const result = await KycService.retryKyc(sessionId, driverId);
      socket.emit('KYC_RETRY_SUCCESS', result);
    } catch (err: any) {
      logger.error(`[KYC Socket] Error in KYC_RETRY_REQUEST: ${err.message}`);
      socket.emit('KYC_ERROR', { message: err.message || 'Failed to retry Video KYC' });
    }
  });

  // Driver 4-minute wait timeout -> Move to Admin Scheduling
  socket.on('KYC_TIMEOUT_TO_SCHEDULE', async (data: { sessionId: string; driverId?: string }) => {
    try {
      const { sessionId } = data || {};
      const driverId = data?.driverId || socket.driverId;
      logger.info(`⏳ [KYC Socket] Driver ${driverId} 4-min timeout to schedule for session ${sessionId}`);
      const result = await KycService.timeoutToSchedule(sessionId, driverId);
      socket.emit('KYC_TIMEOUT_TO_SCHEDULE_SUCCESS', result);
    } catch (err: any) {
      logger.error(`[KYC Socket] Error in KYC_TIMEOUT_TO_SCHEDULE: ${err.message}`);
      socket.emit('KYC_ERROR', { message: err.message || 'Failed to transition to scheduling' });
    }
  });

  // Driver cancels pending KYC request
  socket.on('KYC_CANCEL_REQUEST', async (data: { sessionId: string }) => {
    try {
      const { sessionId } = data || {};
      const driverId = socket.driverId;
      if (!sessionId) {
        return;
      }

      logger.info(`🚫 [KYC Socket] Driver ${driverId} cancelling Video KYC session ${sessionId}`);
      const result = await KycService.cancelKyc(sessionId, driverId);
      socket.emit('KYC_CANCEL_SUCCESS', result);
    } catch (err: any) {
      logger.error(`[KYC Socket] Error in KYC_CANCEL_REQUEST: ${err.message}`);
      socket.emit('KYC_ERROR', { message: err.message || 'Failed to cancel Video KYC' });
    }
  });

  // Driver answers incoming Admin Video KYC call via socket
  socket.on('KYC_DRIVER_ACCEPT', async (data: { sessionId: string; driverId?: string }, callback?: (res: any) => void) => {
    try {
      const { sessionId } = data || {};
      const driverId = data?.driverId || socket.driverId;
      if (!sessionId) return;
      const result = await KycService.driverAcceptKyc(sessionId, driverId);
      socket.join(`kyc_session_${sessionId}`);
      callback?.({ success: true, data: result });
    } catch (err: any) {
      logger.error(`[KYC Socket] Error in KYC_DRIVER_ACCEPT: ${err.message}`);
      callback?.({ success: false, message: err.message || 'Could not accept Video KYC call' });
    }
  });

  // Driver declines incoming Admin Video KYC call via socket
  socket.on('KYC_DRIVER_DECLINE', async (data: { sessionId: string; driverId?: string; reason?: string }, callback?: (res: any) => void) => {
    try {
      const { sessionId, reason } = data || {};
      const driverId = data?.driverId || socket.driverId;
      if (!sessionId) return;
      const result = await KycService.driverDeclineKyc(sessionId, driverId, reason);
      callback?.({ success: true, data: result });
    } catch (err: any) {
      logger.error(`[KYC Socket] Error in KYC_DRIVER_DECLINE: ${err.message}`);
      callback?.({ success: false, message: err.message || 'Could not decline Video KYC call' });
    }
  });

  // Driver joined Agora video call
  socket.on('KYC_DRIVER_JOINED', async (data: { sessionId: string }) => {
    try {
      const { sessionId } = data || {};
      const driverId = socket.driverId;
      logger.info(`🟢 [KYC Socket] Driver ${driverId} joined Agora channel for session ${sessionId}`);

      notifyAdmin('VIDEO_KYC_DRIVER_JOINED', {
        sessionId,
        driverId,
        timestamp: Date.now(),
      });
    } catch (err: any) {
      logger.error(`[KYC Socket] Error in KYC_DRIVER_JOINED: ${err.message}`);
    }
  });

  // Driver left Agora video call
  socket.on('KYC_DRIVER_LEFT', async (data: { sessionId: string }) => {
    try {
      const { sessionId } = data || {};
      const driverId = socket.driverId;
      logger.info(`🔴 [KYC Socket] Driver ${driverId} left Agora channel for session ${sessionId}`);

      notifyAdmin('VIDEO_KYC_DRIVER_LEFT', {
        sessionId,
        driverId,
        timestamp: Date.now(),
      });
    } catch (err: any) {
      logger.error(`[KYC Socket] Error in KYC_DRIVER_LEFT: ${err.message}`);
    }
  });
}

