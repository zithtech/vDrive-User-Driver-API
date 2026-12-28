import { RtcTokenBuilder, RtcRole } from 'agora-access-token';
import config from '../../config';
import { logger } from '../../shared/logger';
import { query } from '../../shared/database';
import { notifyAdmin } from '../../shared/eventBus';
import { getIO } from '../../sockets/socket';
import { KycRepository } from './kyc.repository';
import { VideoKycStatus } from './kyc.model';
import { NotificationService } from '../notifications/notification.service';

export class KycService {
  private static ringTimers = new Map<string, NodeJS.Timeout>();
  private static readonly OUTBOUND_RING_TIMEOUT_SECONDS = 45;

  private static clearRingTimer(sessionId: string): void {
    const existing = this.ringTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      this.ringTimers.delete(sessionId);
    }
  }

  /**
   * Helper to generate Agora RTC token
   */
  public static generateToken(channelName: string, uid: number, role: number = RtcRole.PUBLISHER): string {
    const appId = config.agora.appId;
    const appCertificate = config.agora.appCertificate;
    const expireTimeInSeconds = 3600; // 1 hour validity
    const currentTimestamp = Math.floor(Date.now() / 1000);
    const privilegeExpiredTs = currentTimestamp + expireTimeInSeconds;

    return RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      channelName,
      uid,
      role,
      privilegeExpiredTs
    );
  }

  /**
   * 1. Driver or Admin initiates Video KYC
   */
  public static async requestKyc(
    driverId: string,
    location?: { latitude: number; longitude: number },
    options?: {
      initiatedBy?: string;
      callDirection?: string;
      sendPushNotification?: boolean;
      adminId?: string;
      adminName?: string;
    }
  ): Promise<any> {
    const isAdminOutbound =
      options?.initiatedBy === 'ADMIN' || options?.callDirection === 'ADMIN_TO_DRIVER';

    if (isAdminOutbound) {
      return this.initiateAdminCallToDriver(driverId, location, options);
    }

    // Check if driver has an existing active session
    let session = await KycRepository.findActiveSessionByDriverId(driverId);

    if (!session) {
      const sessionId = `kyc_${driverId}_${Date.now()}`;
      const channelName = `kyc_${driverId.replace(/-/g, '')}`;

      session = await KycRepository.create({
        session_id: sessionId,
        driver_id: driverId,
        channel_name: channelName,
        status: 'QUEUED',
        driver_uid: 0,
        admin_uid: 1,
        location,
      });

      // Update driver onboarding_status
      await query(
        `UPDATE drivers SET onboarding_status = $1, updated_at = NOW() WHERE id = $2`,
        ['VIDEO_KYC_WAITING', driverId]
      );
    } else {
      // Re-requesting reuses the open session: bump updated_at so the admin dashboard treats it
      // as a fresh ring rather than a stale row from whenever the session was first created.
      session = (await KycRepository.update(session.session_id, {})) || session;
    }

    const position = await KycRepository.getQueuePosition(session.session_id);
    const estimatedWaitSeconds = Math.max(60, position * 180); // ~3 min per person in queue

    // Fetch driver details & uploaded documents to forward to Admin
    let driverInfo: any = {};
    let documents: any[] = [];
    try {
      const driverRes = await query(
        `SELECT id, first_name, last_name, phone_number, profile_pic_url, address->>'city' AS city, t2d_id FROM drivers WHERE id = $1`,
        [driverId]
      );
      driverInfo = driverRes.rows[0] || {};

      const docsRes = await query(
        `SELECT id, document_type, document_url, status, document_number FROM driver_documents WHERE driver_id = $1`,
        [driverId]
      );
      documents = docsRes.rows || [];
    } catch (e: any) {
      logger.warn('[KycService] Could not fetch extra driver metadata:', e.message);
    }

    // Generate token for driver
    const driverToken = this.generateToken(session.channel_name, session.driver_uid || 0);

    // Alert Admin Dashboard via Redis event bus
    notifyAdmin('NEW_VIDEO_KYC_REQUEST', {
      sessionId: session.session_id,
      driverId: session.driver_id,
      channelName: session.channel_name,
      position,
      estimatedWaitSeconds,
      driver: driverInfo,
      t2driver: driverInfo?.t2d_id || undefined,
      documents,
      location,
      timestamp: Date.now(),
    });

    logger.info(`📹 [KycService] Driver ${driverId} queued for Video KYC | Session: ${session.session_id} | Pos: ${position}`);

    return {
      sessionId: session.session_id,
      channelName: session.channel_name,
      token: driverToken,
      uid: session.driver_uid || 0,
      status: session.status,
      position,
      estimatedWaitSeconds,
    };
  }

  /**
   * 2. Get Agora RTC Token
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- kept for callers
  public static async getToken(sessionId: string, driverId: string): Promise<any> {
    const session = await KycRepository.findBySessionId(sessionId);
    if (!session) {
      throw new Error('Video KYC session not found');
    }

    const token = this.generateToken(session.channel_name, session.driver_uid || 0);
    return {
      sessionId: session.session_id,
      channelName: session.channel_name,
      token,
      uid: session.driver_uid || 0,
    };
  }

  /**
   * 2b. Renew Agora RTC Token before expiry
   */
  public static async renewToken(sessionId: string): Promise<any> {
    const session = await KycRepository.findBySessionId(sessionId);
    if (!session) {
      throw new Error('Video KYC session not found');
    }

    const token = this.generateToken(session.channel_name, 0);
    return {
      sessionId: session.session_id,
      channelName: session.channel_name,
      token,
      adminToken: token,
      uid: 0,
    };
  }

  /**
   * 3. Get Session Status
   */
  public static async getStatus(driverId: string): Promise<any> {
    const session = await KycRepository.findLatestSessionByDriverId(driverId);
    if (!session) {
      return { status: 'NONE' };
    }

    let position = 0;
    if (session.status === 'QUEUED') {
      position = await KycRepository.getQueuePosition(session.session_id);
    }

    let token = '';
    if (
      session.status === 'IN_CALL' ||
      session.status === 'QUEUED' ||
      session.status === 'RINGING'
    ) {
      token = this.generateToken(session.channel_name, session.driver_uid || 0);
    }

    const createdMs = session.created_at ? new Date(session.created_at).getTime() : Date.now();
    const expiresAt =
      session.status === 'RINGING'
        ? new Date(createdMs + this.OUTBOUND_RING_TIMEOUT_SECONDS * 1000).toISOString()
        : undefined;

    return {
      sessionId: session.session_id,
      channelName: session.channel_name,
      status: session.status,
      position,
      adminName: session.admin_name,
      remarks: session.remarks,
      token,
      uid: session.driver_uid || 0,
      ...(expiresAt ? { expiresAt, timeoutSeconds: this.OUTBOUND_RING_TIMEOUT_SECONDS } : {}),
    };
  }

  /**
   * 1b. Admin initiates outbound Video KYC call to driver's phone
   */
  private static async initiateAdminCallToDriver(
    driverId: string,
    location?: { latitude: number; longitude: number },
    options?: {
      sendPushNotification?: boolean;
      adminId?: string;
      adminName?: string;
    }
  ): Promise<any> {
    const existing = await KycRepository.findActiveSessionByDriverId(driverId);
    if (existing) {
      if (existing.status === 'IN_CALL') {
        throw new Error('Driver is already in an active Video KYC call');
      }
      // Close any stale QUEUED or RINGING session cleanly before placing a new call
      this.clearRingTimer(existing.session_id);
      await KycRepository.update(existing.session_id, {
        status: 'CANCELLED',
        ended_at: new Date(),
      });
    }

    const sessionId = `kyc_${driverId}_${Date.now()}`;
    const channelName = `kyc_${driverId.replace(/-/g, '')}_${Date.now().toString(36)}`;
    const adminUid = Math.floor(100000 + Math.random() * 900000);
    const adminName = options?.adminName || 'T2Drive Verification Officer';

    await KycRepository.create({
      session_id: sessionId,
      driver_id: driverId,
      channel_name: channelName,
      status: 'RINGING',
      driver_uid: 0,
      admin_uid: adminUid,
      location,
    });

    await KycRepository.update(sessionId, {
      admin_id: options?.adminId,
      admin_name: adminName,
    });

    const adminToken = this.generateToken(channelName, 0);
    const driverToken = this.generateToken(channelName, 0);
    const timeoutSeconds = this.OUTBOUND_RING_TIMEOUT_SECONDS;
    const expiresAt = new Date(Date.now() + timeoutSeconds * 1000).toISOString();

    const driverCallPayload = {
      sessionId,
      driverId,
      channelName,
      token: driverToken,
      uid: 0,
      adminName,
      callerName: 'T2Drive Video KYC',
      callDirection: 'ADMIN_TO_DRIVER',
      timeoutSeconds,
      expiresAt,
      timestamp: Date.now(),
    };

    // 1. Real-time Socket.IO ring for foreground Driver App
    try {
      const io = getIO();
      io.to(`driver_${driverId}`)
        .to(`kyc_${driverId}`)
        .emit('DRIVER_INCOMING_VIDEO_KYC', driverCallPayload);
      logger.info(`📞 [KycService] DRIVER_INCOMING_VIDEO_KYC emitted to driver_${driverId}`);
    } catch (e: any) {
      logger.warn(`[KycService] Socket emit DRIVER_INCOMING_VIDEO_KYC failed: ${e.message}`);
    }

    // 2. High-priority data-only FCM push to wake background/locked/killed phone
    let pushSent = false;
    if (options?.sendPushNotification !== false) {
      try {
        const msgId = await NotificationService.sendNotificationToDriver(
          driverId,
          'Incoming Video KYC Call',
          `${adminName} is calling to verify your documents. Tap to answer.`,
          {
            type: 'VIDEO_KYC_INCOMING_CALL',
            sessionId,
            driverId,
            channelName,
            token: driverToken,
            uid: '0',
            adminName,
            callerName: 'T2Drive Video KYC',
            timeoutSeconds: String(timeoutSeconds),
            expiresAt,
          }
        );
        pushSent = Boolean(msgId);
      } catch (err: any) {
        logger.warn(`[KycService] Outbound KYC FCM push warning for ${driverId}: ${err.message}`);
      }
    }

    // 3. Server-side 45s ring expiration timer
    this.clearRingTimer(sessionId);
    const timer = setTimeout(async () => {
      this.ringTimers.delete(sessionId);
      try {
        const current = await KycRepository.findBySessionId(sessionId);
        if (!current || current.status !== 'RINGING') return;

        await KycRepository.update(sessionId, {
          status: 'MISSED',
          remarks: 'Driver did not answer within 45 seconds',
          ended_at: new Date(),
        });

        notifyAdmin('VIDEO_KYC_CALL_TIMEOUT', {
          sessionId,
          driverId,
          timestamp: Date.now(),
        });

        try {
          const io = getIO();
          io.to(`driver_${driverId}`)
            .to(`kyc_${driverId}`)
            .to(`kyc_session_${sessionId}`)
            .emit('VIDEO_KYC_CALL_CANCELLED', {
              sessionId,
              driverId,
              reason: 'TIMEOUT',
              message: 'Missed Video KYC verification call.',
            });
        } catch {
          // ignore
        }

        try {
          await NotificationService.sendNotificationToDriver(
            driverId,
            'Missed Video KYC Call',
            'You missed a live Video KYC call from T2Drive Admin.',
            {
              type: 'VIDEO_KYC_CALL_MISSED',
              sessionId,
              driverId,
            }
          );
        } catch {
          // ignore
        }
      } catch (err: any) {
        logger.error(`[KycService] Ring timeout handler error for ${sessionId}: ${err.message}`);
      }
    }, timeoutSeconds * 1000);
    this.ringTimers.set(sessionId, timer);

    logger.info(`📲 [KycService] Outbound Video KYC call initiated for ${driverId} | Session: ${sessionId} | Push: ${pushSent}`);

    return {
      sessionId,
      channelName,
      token: adminToken,
      adminToken,
      adminUid,
      status: 'RINGING',
      pushSent,
      timeoutSeconds,
    };
  }

  /**
   * 4. Driver / Admin cancels pending or active Video KYC
   */
  public static async cancelKyc(sessionId: string, driverId?: string, action?: string): Promise<any> {
    const session = await KycRepository.findBySessionId(sessionId);
    if (!session) {
      throw new Error('Video KYC session not found');
    }

    this.clearRingTimer(sessionId);
    const dId = driverId || session.driver_id;
    const wasRinging = session.status === 'RINGING';
    const nextStatus: VideoKycStatus = wasRinging && action === 'TIMEOUT' ? 'MISSED' : 'CANCELLED';

    await KycRepository.update(sessionId, { status: nextStatus, ended_at: new Date() });

    // Only revert driver onboarding_status if it was placed in a live KYC waiting/call state
    await query(
      `UPDATE drivers
       SET onboarding_status = CASE
         WHEN onboarding_status IN ('VIDEO_KYC_WAITING', 'VIDEO_KYC_RETRYING', 'VIDEO_KYC_IN_PROGRESS')
         THEN 'DOCS_SUBMITTED'
         ELSE onboarding_status
       END,
       updated_at = NOW()
       WHERE id = $1`,
      [dId]
    );

    // Notify Admin Dashboard
    notifyAdmin('VIDEO_KYC_CANCELLED', {
      sessionId,
      driverId: dId,
      action,
      timestamp: Date.now(),
    });

    // Notify Driver App via socket so they dismiss incoming call or exit call screen immediately
    try {
      const io = getIO();
      const cancelPayload = {
        sessionId,
        driverId: dId,
        action: action || 'HANGUP',
        message:
          action === 'TIMEOUT'
            ? 'Missed Video KYC verification call.'
            : 'The verification call was ended by the officer.',
      };
      io.to(`driver_${dId}`)
        .to(`kyc_${dId}`)
        .to(`kyc_session_${sessionId}`)
        .emit('KYC_ADMIN_DISCONNECTED', cancelPayload);
      io.to(`driver_${dId}`)
        .to(`kyc_${dId}`)
        .to(`kyc_session_${sessionId}`)
        .emit('VIDEO_KYC_CALL_CANCELLED', cancelPayload);
      logger.info(`🚫 [KycService] Session ${sessionId} cancelled; disconnect/cancel emitted to driver_${dId}`);
    } catch (e: any) {
      logger.warn('[KycService] Error emitting cancel events:', e.message);
    }

    // Dismiss ringing push notification on driver's phone if call was still ringing
    if (wasRinging) {
      try {
        await NotificationService.sendNotificationToDriver(
          dId,
          action === 'TIMEOUT' ? 'Missed Video KYC Call' : 'Video KYC Call Ended',
          action === 'TIMEOUT'
            ? 'You missed a live Video KYC call from T2Drive Admin.'
            : 'The verification call was cancelled.',
          {
            type: action === 'TIMEOUT' ? 'VIDEO_KYC_CALL_MISSED' : 'VIDEO_KYC_CALL_CANCELLED',
            sessionId,
            driverId: dId,
          }
        );
      } catch {
        // ignore if driver has no FCM token
      }
    }

    logger.info(`🚫 [KycService] Session ${sessionId} (${nextStatus}) for driver ${dId}`);
    return { success: true };
  }

  /**
   * 4b. Driver answers incoming Admin Video KYC call on phone
   */
  public static async driverAcceptKyc(sessionId: string, driverId?: string): Promise<any> {
    const session = await KycRepository.findBySessionId(sessionId);
    if (!session) {
      throw new Error('Video KYC session not found');
    }
    if (['CANCELLED', 'MISSED', 'DECLINED', 'COMPLETED', 'REJECTED'].includes(session.status)) {
      throw new Error(`This Video KYC call is no longer active (${session.status})`);
    }

    this.clearRingTimer(sessionId);
    const dId = driverId || session.driver_id;

    await KycRepository.update(sessionId, {
      status: 'IN_CALL',
      started_at: session.started_at || new Date(),
    });

    await query(
      `UPDATE drivers SET onboarding_status = 'VIDEO_KYC_IN_PROGRESS', updated_at = NOW() WHERE id = $1`,
      [dId]
    );

    const driverToken = this.generateToken(session.channel_name, session.driver_uid || 0);

    notifyAdmin('VIDEO_KYC_CALL_ACCEPTED', {
      sessionId: session.session_id,
      driverId: dId,
      acceptedBy: 'DRIVER',
      timestamp: Date.now(),
    });

    logger.info(`✅ [KycService] Driver ${dId} accepted incoming call ${sessionId}`);

    return {
      sessionId: session.session_id,
      channelName: session.channel_name,
      token: driverToken,
      uid: session.driver_uid || 0,
      adminName: session.admin_name || 'Verification Officer',
    };
  }

  /**
   * 4c. Driver declines incoming Admin Video KYC call on phone
   */
  public static async driverDeclineKyc(
    sessionId: string,
    driverId?: string,
    reason?: string
  ): Promise<any> {
    const session = await KycRepository.findBySessionId(sessionId);
    if (!session) {
      return { success: true };
    }

    this.clearRingTimer(sessionId);
    const dId = driverId || session.driver_id;

    await KycRepository.update(sessionId, {
      status: 'DECLINED',
      remarks: reason || 'Declined by driver',
      ended_at: new Date(),
    });

    notifyAdmin('VIDEO_KYC_CALL_DECLINED', {
      sessionId: session.session_id,
      driverId: dId,
      reason: reason || 'Driver declined the incoming Video KYC call.',
      timestamp: Date.now(),
    });

    logger.info(`📵 [KycService] Driver ${dId} declined incoming call ${sessionId}`);
    return { success: true };
  }

  /**
   * 5. Admin accepts Video KYC request
   */
  public static async acceptKyc(
    sessionId: string,
    adminId?: string,
    adminName?: string
  ): Promise<any> {
    const session = await KycRepository.findBySessionId(sessionId);
    if (!session) {
      throw new Error('Video KYC session not found');
    }

    const officerName = adminName || 'Verification Officer';
    const claimed = await KycRepository.claimForAdmin(sessionId, adminId || null, officerName);
    if (!claimed) {
      const err: any = new Error(
        session.status === 'IN_CALL'
          ? `This call was already answered by ${session.admin_name || 'another officer'}`
          : `This Video KYC call is no longer active (${session.status})`
      );
      err.statusCode = 409;
      throw err;
    }

    this.clearRingTimer(sessionId);

    // Tell every admin dashboard so the incoming-call banner stops ringing on the others.
    notifyAdmin('VIDEO_KYC_CALL_ACCEPTED', {
      sessionId: session.session_id,
      driverId: session.driver_id,
      acceptedBy: 'ADMIN',
      adminId: adminId || null,
      adminName: officerName,
      timestamp: Date.now(),
    });

    // Generate unique numeric UID for admin and wildcard token (uid 0) to avoid UID_CONFLICT
    const adminUid = Math.floor(100000 + Math.random() * 900000);
    const adminToken = this.generateToken(session.channel_name, 0);
    const driverToken = this.generateToken(session.channel_name, session.driver_uid || 0);

    // Update driver onboarding status
    await query(
      `UPDATE drivers SET onboarding_status = $1, updated_at = NOW() WHERE id = $2`,
      ['VIDEO_KYC_IN_PROGRESS', session.driver_id]
    );

    // Push real-time event to driver's socket room
    try {
      const io = getIO();
      const payload = {
        sessionId: session.session_id,
        channelName: session.channel_name,
        token: driverToken,
        uid: session.driver_uid || 0,
        adminName: adminName || 'Verification Officer',
      };
      io.to(`driver_${session.driver_id}`)
        .to(`kyc_${session.driver_id}`)
        .to(`kyc_session_${session.session_id}`)
        .emit('KYC_CALL_ACCEPTED', payload);
      logger.info(`📞 [KycService] KYC_CALL_ACCEPTED emitted to driver_${session.driver_id}, kyc_${session.driver_id}, kyc_session_${session.session_id}`);
    } catch (e: any) {
      logger.warn('[KycService] Failed to emit via socket, relying on Redis bus:', e.message);
    }

    return {
      sessionId: session.session_id,
      channelName: session.channel_name,
      adminToken,
      adminUid,
      driverId: session.driver_id,
      status: 'IN_CALL',
    };
  }

  /**
   * 6. Admin sends live instruction prompt to driver during call
   */
  public static async sendPrompt(sessionId: string, promptText: string): Promise<any> {
    const session = await KycRepository.findBySessionId(sessionId);
    if (!session) throw new Error('Video KYC session not found');

    try {
      const io = getIO();
      io.to(`driver_${session.driver_id}`)
        .to(`kyc_${session.driver_id}`)
        .to(`kyc_session_${session.session_id}`)
        .emit('KYC_ADMIN_PROMPT', { promptText });
    } catch (e: any) {
      logger.warn('[KycService] Error emitting prompt:', e.message);
    }

    return { success: true };
  }

  /**
   * 7. Admin submits final verdict (Approved / Rejected)
   */
  public static async submitVerdict(
    sessionId: string,
    status: 'APPROVED' | 'REJECTED',
    remarks?: string,
    rejectionReasons?: string[]
  ): Promise<any> {
    const session = await KycRepository.findBySessionId(sessionId);
    if (!session) throw new Error('Video KYC session not found');

    const kycStatus: VideoKycStatus = status === 'APPROVED' ? 'COMPLETED' : 'REJECTED';

    await KycRepository.update(sessionId, {
      status: kycStatus,
      remarks,
      rejection_reasons: rejectionReasons,
      ended_at: new Date(),
    });

    // On Video KYC approval, advance driver to KYC_VERIFIED while keeping status pending_verification until Driving Test is approved
    const driverOnboardingStatus = status === 'APPROVED' ? 'KYC_VERIFIED' : 'DOCS_REJECTED';
    const driverKycStatus = status === 'APPROVED' ? 'verified' : 'rejected';

    // Update driver in DB
    await query(
      `UPDATE drivers 
       SET onboarding_status = $1, 
           kyc_status = $2, 
           status = 'pending_verification',
           updated_at = NOW() 
       WHERE id = $3`,
      [driverOnboardingStatus, driverKycStatus, session.driver_id]
    );

    // Real-time notification to driver app
    try {
      const io = getIO();
      const verdictPayload = {
        sessionId: session.session_id,
        status,
        onboarding_status: driverOnboardingStatus,
        remarks,
        rejectionReasons,
      };
      io.to(`driver_${session.driver_id}`)
        .to(`kyc_${session.driver_id}`)
        .to(`kyc_session_${session.session_id}`)
        .emit('KYC_RESULT', verdictPayload);
      logger.info(`✅ [KycService] KYC_RESULT (${status}) emitted to driver_${session.driver_id}, kyc_${session.driver_id}, kyc_session_${session.session_id}`);
    } catch (e: any) {
      logger.warn('[KycService] Error emitting verdict:', e.message);
    }

    // Notify driver to proceed to Stage 3 (Driving Test) — final activation happens only after Driving Test approval
    if (status === 'APPROVED') {
      NotificationService.sendNotificationToDriver(
        session.driver_id,
        'Video KYC Approved!',
        'Your Video KYC is verified. Please complete your Driving Assessment next to activate your account.',
        {
          type: 'VIDEO_KYC_APPROVED',
          onboarding_status: 'KYC_VERIFIED',
          sessionId: session.session_id,
        }
      ).catch((err: any) =>
        logger.error(`Failed to send Video KYC approved notification: ${err?.message || err}`)
      );
    } else {
      NotificationService.sendNotificationToDriver(
        session.driver_id,
        'Video KYC Rejected',
        remarks || 'Your Video KYC verification was not approved. Please review your documents and retry.',
        {
          type: 'VIDEO_KYC_REJECTED',
          onboarding_status: 'DOCS_REJECTED',
          sessionId: session.session_id,
        }
      ).catch((err: any) =>
        logger.error(`Failed to send Video KYC rejected notification: ${err?.message || err}`)
      );
    }

    return {
      success: true,
      sessionId,
      driverId: session.driver_id,
      status,
    };
  }

  /**
   * 8. Admin fetches active Video KYC queue
   */
  public static async getQueue(): Promise<any[]> {
    return KycRepository.getQueue();
  }

  /**
   * 9. Driver: Retry Video KYC after 2 minutes (Attempt 2)
   */
  public static async retryKyc(sessionId: string, driverId?: string): Promise<any> {
    const session = await KycRepository.findBySessionId(sessionId);
    const targetDriverId = driverId || session?.driver_id;
    if (!session && !targetDriverId) throw new Error('Video KYC session not found');

    if (session) {
      await KycRepository.update(sessionId, { status: 'RETRYING' });
    }

    if (targetDriverId) {
      await query(
        `UPDATE drivers SET onboarding_status = 'VIDEO_KYC_RETRYING', updated_at = NOW() WHERE id = $1`,
        [targetDriverId]
      );

      try {
        await NotificationService.sendNotificationToDriver(
          targetDriverId,
          'Video KYC Retrying',
          'Connecting to an available KYC officer (Attempt 2)...',
          { type: 'KYC_RETRYING', sessionId }
        );
      } catch (err: any) {
        logger.warn(`[KycService] FCM notify retry error: ${err.message}`);
      }
    }

    notifyAdmin('KYC_RETRY_REQUEST', {
      sessionId,
      driverId: targetDriverId,
      status: 'VIDEO_KYC_RETRYING',
      attempt: 2,
      timestamp: Date.now(),
    });

    try {
      const io = getIO();
      io.to(`kyc_session_${sessionId}`)
        .to(`driver_${targetDriverId}`)
        .to(`kyc_${targetDriverId}`)
        .emit('KYC_STATUS_UPDATED', {
          sessionId,
          status: 'RETRYING',
          attempt: 2,
        });
    } catch (e: any) {
      logger.warn('[KycService] Error emitting retry status:', e.message);
    }

    logger.info(`🔄 [KycService] Driver ${targetDriverId} auto-retried Video KYC | Session: ${sessionId}`);
    return { success: true, sessionId, status: 'RETRYING', attempt: 2 };
  }

  /**
   * 10. Driver / Timeout: Transition to Scheduling after 4 minutes
   */
  public static async timeoutToSchedule(sessionId: string, driverId?: string): Promise<any> {
    const session = await KycRepository.findBySessionId(sessionId);
    const targetDriverId = driverId || session?.driver_id;
    if (!session && !targetDriverId) throw new Error('Video KYC session not found');

    if (session) {
      await KycRepository.update(sessionId, { status: 'PENDING_SCHEDULING' });
    }

    if (targetDriverId) {
      await query(
        `UPDATE drivers SET onboarding_status = 'VIDEO_KYC_PENDING_SCHEDULING', updated_at = NOW() WHERE id = $1`,
        [targetDriverId]
      );
    }

    notifyAdmin('KYC_TIMEOUT_TO_SCHEDULE', {
      sessionId,
      driverId: targetDriverId,
      status: 'VIDEO_KYC_PENDING_SCHEDULING',
      timestamp: Date.now(),
    });

    try {
      const io = getIO();
      io.to(`kyc_session_${sessionId}`)
        .to(`driver_${targetDriverId}`)
        .to(`kyc_${targetDriverId}`)
        .emit('KYC_STATUS_UPDATED', {
          sessionId,
          status: 'PENDING_SCHEDULING',
        });
    } catch (e: any) {
      logger.warn('[KycService] Error emitting timeout to schedule status:', e.message);
    }

    logger.info(`⏳ [KycService] Driver ${targetDriverId} 4-min wait timeout -> Moved to Scheduling | Session: ${sessionId}`);
    return { success: true, sessionId, status: 'PENDING_SCHEDULING' };
  }

  /**
   * 11. Admin: Schedule Video KYC Appointment for Driver
   */
  public static async scheduleAppointment(payload: {
    driverId: string;
    sessionId?: string;
    date: string;
    startTime: string;
    endTime: string;
    slotLabel: string;
    officerName?: string;
    notes?: string;
    notification?: { title: string; message: string };
  }): Promise<any> {
    const { driverId, sessionId, date, startTime, endTime, slotLabel, officerName, notes } = payload;

    // Check double booking for this date & slot
    const existing = await query(
      `SELECT id FROM video_kyc_appointments WHERE appointment_date = $1 AND start_time = $2 AND end_time = $3 AND status = 'SCHEDULED' AND driver_id != $4`,
      [date, startTime, endTime, driverId]
    );
    if (existing.rows.length > 0) {
      throw new Error(`Time slot ${slotLabel} on ${date} is already booked by another driver.`);
    }

    // Persist appointment
    const appointment = await KycRepository.createOrUpdateAppointment({
      driverId,
      sessionId,
      date,
      startTime,
      endTime,
      slotLabel,
      officerName: officerName || 'Verification Officer - Desk 1',
      notes,
    });

    // Update driver onboarding_status
    await query(
      `UPDATE drivers SET onboarding_status = 'VIDEO_KYC_SCHEDULED', updated_at = NOW() WHERE id = $1`,
      [driverId]
    );

    if (sessionId) {
      await KycRepository.update(sessionId, { status: 'SCHEDULED' });
    }

    // Real-time notification to driver socket
    const appointmentEvent = {
      appointmentId: appointment.id,
      driverId,
      date,
      startTime,
      endTime,
      slot: {
        id: `slot_${startTime.replace(':', '')}_${endTime.replace(':', '')}`,
        label: slotLabel,
        startTime,
        endTime,
      },
      officerName: officerName || 'Verification Officer - Desk 1',
      notification: {
        title: 'Video KYC Scheduled',
        message: `Your Video KYC appointment has been scheduled for ${slotLabel} on ${date}. Please be available at the scheduled time to complete your verification.`,
      },
      timestamp: Date.now(),
    };

    try {
      const io = getIO();
      io.to(`driver_${driverId}`)
        .to(`kyc_${driverId}`)
        .emit('KYC_APPOINTMENT_SCHEDULED', appointmentEvent);
      logger.info(`📅 [KycService] KYC_APPOINTMENT_SCHEDULED emitted to driver_${driverId}`);
    } catch (e: any) {
      logger.warn('[KycService] Error emitting appointment scheduled event:', e.message);
    }

    // Push notification to driver device via FCM
    try {
      await NotificationService.sendNotificationToDriver(
        driverId,
        payload.notification?.title || 'Video KYC Scheduled',
        payload.notification?.message ||
          `Your Video KYC appointment has been scheduled for ${slotLabel} on ${date}. Please be available at the scheduled time to complete your verification.`,
        {
          type: 'KYC_APPOINTMENT_SCHEDULED',
          appointmentId: appointment.id,
          date,
          startTime,
          endTime,
          slotLabel,
        }
      );
      logger.info(`📲 [KycService] Push notification sent to driver ${driverId}`);
    } catch (err: any) {
      logger.warn(`[KycService] FCM push notification error: ${err.message}`);
    }

    return {
      success: true,
      appointment,
      appointmentEvent,
    };
  }

  /**
   * 12. Driver: Get scheduled Video KYC appointment
   */
  public static async getAppointment(driverId: string): Promise<any> {
    const appointment = await KycRepository.getAppointmentByDriverId(driverId);
    return appointment;
  }

  /**
   * 13. Admin: Get Video KYC Call History
   */
  public static async getHistory(): Promise<any[]> {
    return KycRepository.getCallHistory();
  }

  /**
   * 14. Admin: Get available time slots (with booking status for given date)
   */
  public static async getSlots(date?: string): Promise<any[]> {
    return KycRepository.getAvailabilitySlots(date);
  }

  /**
   * 15. Admin: Add custom availability time slot
   */
  public static async addSlot(slot: {
    id: string;
    startTime: string;
    endTime: string;
    label: string;
  }): Promise<any> {
    return KycRepository.addAvailabilitySlot(slot);
  }

  /**
   * 16. Admin: Delete availability time slot
   */
  public static async deleteSlot(slotId: string): Promise<boolean> {
    return KycRepository.deleteAvailabilitySlot(slotId);
  }
}

