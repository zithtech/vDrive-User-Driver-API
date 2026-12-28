import { Request, Response } from 'express';
import { logger } from '../../shared/logger';
import { query } from '../../shared/database';
import { DrivingTestRepository } from './driving-test.repository';
import { DrivingTestService } from './driving-test.service';
import { NotificationService } from '../notifications/notification.service';
import { EmailService } from '../email/email.service';
import { getIO } from '../../sockets/socket';

export class DrivingTestController {
  /**
   * GET /api/driving-test/eligibility/:driverId
   * Validates if Document KYC & Video KYC are both approved
   */
  public static async checkEligibility(req: Request, res: Response): Promise<any> {
    try {
      const { driverId } = req.params;

      // Check driver record
      const driverRes = await query(
        `SELECT id, onboarding_status, kyc_status, status FROM drivers WHERE id = $1`,
        [driverId]
      );

      if (driverRes.rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Driver not found' });
      }

      const driver = driverRes.rows[0];
      const onboardingStatus = (driver.onboarding_status || '').toUpperCase();
      const kycStatus = (driver.kyc_status || '').toUpperCase();

      const postDocsStatuses = new Set([
        'DOCUMENTS_APPROVED',
        'DOCUMENTS_VERIFIED',
        'VIDEO_KYC_WAITING',
        'VIDEO_KYC_RETRYING',
        'VIDEO_KYC_IN_PROGRESS',
        'VIDEO_KYC_PENDING_SCHEDULING',
        'VIDEO_KYC_SCHEDULED',
        'KYC_VERIFIED',
        'DRIVING_TEST_INTRO',
        'DRIVING_TEST_ELIGIBLE',
        'DRIVING_TEST_IN_PROGRESS',
        'DRIVING_TEST_SUBMITTED',
        'DRIVING_TEST_PENDING_APPROVAL',
        'DRIVING_TEST_RETEST_REQUIRED',
        'ONBOARDING_COMPLETED',
        'SUBSCRIPTION_ACTIVE',
        'ACTIVE',
      ]);
      const postKycStatuses = new Set([
        'KYC_VERIFIED',
        'DRIVING_TEST_INTRO',
        'DRIVING_TEST_ELIGIBLE',
        'DRIVING_TEST_IN_PROGRESS',
        'DRIVING_TEST_SUBMITTED',
        'DRIVING_TEST_PENDING_APPROVAL',
        'DRIVING_TEST_RETEST_REQUIRED',
        'ONBOARDING_COMPLETED',
        'SUBSCRIPTION_ACTIVE',
        'ACTIVE',
      ]);

      // Check verified documents count
      const docsRes = await query(
        `SELECT COUNT(*) as verified_count FROM driver_documents 
         WHERE driver_id = $1 AND (UPPER(status) = 'APPROVED' OR UPPER(status) = 'VERIFIED')`,
        [driverId]
      );
      const verifiedDocsCount = parseInt(docsRes.rows[0]?.verified_count || '0', 10);
      const documentKycApproved = verifiedDocsCount >= 4 || postDocsStatuses.has(onboardingStatus);

      // Check Video KYC
      const vkycRes = await query(
        `SELECT status FROM video_kyc_sessions WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [driverId]
      );
      const vkycStatus = (vkycRes.rows[0]?.status || '').toUpperCase();
      const videoKycApproved =
        vkycStatus === 'COMPLETED' ||
        vkycStatus === 'VERIFIED' ||
        vkycStatus === 'APPROVED' ||
        kycStatus === 'VERIFIED' ||
        postKycStatuses.has(onboardingStatus);

      const isEligible = documentKycApproved && videoKycApproved;

      return res.status(200).json({
        success: true,
        driverId,
        eligible: isEligible,
        documentKycApproved,
        videoKycApproved,
        drivingTestUnlocked: isEligible,
        message: isEligible
          ? 'KYC verified. Driving test is unlocked.'
          : 'Both Document KYC and Video KYC must be approved before taking the driving test.',
      });
    } catch (err: any) {
      logger.error('Error in checkEligibility:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  /**
   * GET /api/driving-test/routes/assigned/:driverId
   */
  public static async getAssignedRoute(req: Request, res: Response): Promise<any> {
    try {
      const route = await DrivingTestRepository.getActiveRoute();
      return res.status(200).json({ success: true, route });
    } catch (err: any) {
      logger.error('Error in getAssignedRoute:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  /**
   * POST /api/driving-test/start
   */
  public static async startSession(req: Request, res: Response): Promise<any> {
    try {
      const { driverId, deviceModel, simultaneousCameraSupported } = req.body;
      let { routeId } = req.body;

      // Validate routeId is a valid UUID, otherwise fallback to the active route
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!routeId || !uuidRegex.test(routeId)) {
        const activeRoute = await DrivingTestRepository.getActiveRoute();
        routeId = activeRoute?.id || null;
      }

      // 30 days retention expiry
      const retentionExpiry = new Date();
      retentionExpiry.setDate(retentionExpiry.getDate() + 30);

      const session = await DrivingTestRepository.createSession({
        driverId,
        routeId,
        deviceModel,
        simultaneousCameraSupported: !!simultaneousCameraSupported,
        retentionExpiresAt: retentionExpiry,
      });

      // Update driver onboarding status to DRIVING_TEST_IN_PROGRESS
      await query(`UPDATE drivers SET onboarding_status = 'DRIVING_TEST_IN_PROGRESS' WHERE id = $1`, [driverId]);

      return res.status(201).json({
        success: true,
        sessionId: session.id,
        status: session.status,
        retentionExpiresAt: session.retention_expires_at,
      });
    } catch (err: any) {
      logger.error('Error in startSession:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  /**
   * POST /api/driving-test/recordings/upload-url
   */
  public static async getChunkUploadUrl(req: Request, res: Response): Promise<any> {
    try {
      const { sessionId, cameraType, segmentIndex, contentType } = req.body;

      const result = await DrivingTestService.getChunkUploadUrl(
        sessionId,
        cameraType || 'REAR',
        segmentIndex || 1,
        contentType || 'video/mp4'
      );

      return res.status(200).json({
        success: true,
        uploadUrl: result.uploadUrl,
        fileUrl: result.fileUrl,
        s3Key: result.key,
      });
    } catch (err: any) {
      logger.error('Error in getChunkUploadUrl:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  /**
   * POST /api/driving-test/recordings/segment
   */
  public static async registerRecordingSegment(req: Request, res: Response): Promise<any> {
    try {
      const { sessionId, cameraType, segmentIndex, durationMs, s3Key, fileSizeBytes, checksum } = req.body;

      if (!sessionId || !s3Key) {
        return res.status(400).json({
          success: false,
          message: 'sessionId and s3Key are required after S3 upload completes',
        });
      }

      const recording = await DrivingTestRepository.saveRecordingSegment({
        sessionId,
        cameraType: cameraType || 'REAR',
        segmentIndex: segmentIndex || 1,
        durationMs: durationMs || 60000,
        s3Bucket: process.env.S3_BUCKET_NAME || 't2drive-016829298433-ap-south-1-an',
        s3Key,
        fileSizeBytes: fileSizeBytes || 0,
        checksum,
      });

      return res.status(201).json({ success: true, recordingId: recording.id, s3Key });
    } catch (err: any) {
      logger.error('Error in registerRecordingSegment:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  /**
   * POST /api/driving-test/telemetry
   */
  public static async receiveTelemetryBatch(req: Request, res: Response): Promise<any> {
    try {
      const { sessionId, telemetryPoints } = req.body;
      const count = await DrivingTestRepository.insertTelemetryBatch(sessionId, telemetryPoints);
      return res.status(200).json({ success: true, count });
    } catch (err: any) {
      logger.error('Error in receiveTelemetryBatch:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  /**
   * POST /api/driving-test/checkpoint
   */
  public static async logCheckpointArrival(req: Request, res: Response): Promise<any> {
    try {
      const { sessionId, checkpointId } = req.body;
      return res.status(200).json({
        success: true,
        sessionId,
        checkpointId,
        message: 'Checkpoint logged successfully',
      });
    } catch (err: any) {
      logger.error('Error in logCheckpointArrival:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  private static parseJsonField<T>(raw: unknown): T | null {
    if (!raw) return null;
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    }
    return raw as T;
  }

  /**
   * POST /api/driving-test/complete
   */
  public static async completeSession(req: Request, res: Response): Promise<any> {
    try {
      const {
        sessionId,
        driverId,
        totalDurationSeconds,
        totalDistanceMeters,
        checkpointsCompleted,
        eventsSummary,
        testMode,
      } = req.body;

      if (!sessionId) {
        return res.status(400).json({ success: false, message: 'sessionId is required' });
      }

      const existingSession = await DrivingTestRepository.getSessionById(sessionId);
      const effectiveDriverId = driverId || existingSession?.driver_id;

      const parsedDuration = Number(totalDurationSeconds);
      const safeDurationSeconds =
        Number.isFinite(parsedDuration) && parsedDuration > 0
          ? Math.round(parsedDuration)
          : existingSession?.started_at
            ? Math.max(1, Math.round((Date.now() - new Date(existingSession.started_at).getTime()) / 1000))
            : 0;

      const parsedDistance = Number(totalDistanceMeters);
      const safeDistanceMeters =
        Number.isFinite(parsedDistance) && parsedDistance >= 0 ? Math.round(parsedDistance) : 0;

      // 1. Fetch telemetry logs
      const telemetry = await DrivingTestRepository.getTelemetryBySession(sessionId);

      // 2. Run Score Engine
      const scoreResult = DrivingTestService.calculateScore(
        telemetry,
        Array.isArray(checkpointsCompleted) ? checkpointsCompleted : [],
        safeDurationSeconds,
        safeDistanceMeters,
        Array.isArray(eventsSummary) ? eventsSummary : [],
        testMode
      );

      const requiresRetest =
        scoreResult.autoVerdict === 'RECOMMENDED_FAIL' ||
        scoreResult.autoVerdict === 'INSUFFICIENT_DATA';

      // 3. Complete session in DB
      const updatedSession = await DrivingTestRepository.completeSession(sessionId, {
        status: requiresRetest ? 'FAILED' : 'COMPLETED',
        totalDurationSeconds: safeDurationSeconds,
        totalDistanceMeters: scoreResult.computedDistanceMeters,
        driveScore: scoreResult.driveScore,
        scoreBreakdown: scoreResult.scoreBreakdown,
        autoVerdict: scoreResult.autoVerdict,
        infractions: scoreResult.infractions,
      });

      // 4. Update Driver Onboarding Status
      const nextDriverStatus = requiresRetest
        ? 'DRIVING_TEST_RETEST_REQUIRED'
        : 'DRIVING_TEST_PENDING_APPROVAL';

      if (effectiveDriverId) {
        await query(`UPDATE drivers SET onboarding_status = $1 WHERE id = $2`, [
          nextDriverStatus,
          effectiveDriverId,
        ]);
      }

      return res.status(200).json({
        success: true,
        sessionId,
        driveScore: scoreResult.driveScore,
        scoreBreakdown: scoreResult.scoreBreakdown,
        autoVerdict: scoreResult.autoVerdict,
        infractions: scoreResult.infractions,
        notes: scoreResult.notes,
        session: updatedSession,
      });
    } catch (err: any) {
      logger.error('Error in completeSession:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  /**
   * GET /api/driving-test/result/:sessionId
   */
  public static async getSessionResult(req: Request, res: Response): Promise<any> {
    try {
      const { sessionId } = req.params;
      const session = await DrivingTestRepository.getSessionById(sessionId);

      if (!session) {
        return res.status(404).json({ success: false, message: 'Session not found' });
      }

      const scoreBreakdown = DrivingTestController.parseJsonField(session.score_breakdown);
      const infractions = DrivingTestController.parseJsonField(session.infractions_count);

      return res.status(200).json({
        success: true,
        sessionId: session.id,
        status: session.status,
        score: session.drive_score,
        verdict: session.auto_verdict,
        scoreBreakdown,
        infractions,
        adminDecision: session.admin_decision,
        adminNotes: session.admin_notes,
        totalDurationSeconds: session.total_duration_seconds,
        totalDistanceMeters: session.total_distance_meters,
        completedAt: session.completed_at,
        reviewedAt: session.reviewed_at,
      });
    } catch (err: any) {
      logger.error('Error in getSessionResult:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  /**
   * GET /api/drivers/onboarding-status/:driverId
   */
  public static async getUnifiedOnboardingStatus(req: Request, res: Response): Promise<any> {
    try {
      const { driverId } = req.params;
      const driverRes = await query(`SELECT * FROM drivers WHERE id = $1`, [driverId]);

      if (driverRes.rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Driver not found' });
      }

      const driver = driverRes.rows[0];

      const onboardingUpper = String(driver.onboarding_status || '').toUpperCase();

      // Compute real Document KYC stage status
      const docsRes = await query(
        `SELECT document_type, status FROM driver_documents WHERE driver_id = $1`,
        [driverId]
      );
      const docs = docsRes.rows || [];
      const mandatoryDocs = ['aadhaar_card', 'driving_license', 'pan_card', 'profile_selfie'];
      const docsMap = new Map<string, string>();
      docs.forEach((d: any) => {
        const key = String(d.document_type || '')
          .toLowerCase()
          .replace('aadhar_card', 'aadhaar_card');
        docsMap.set(key, String(d.status || '').toLowerCase());
      });
      const allMandatoryVerified = mandatoryDocs.every((t) => docsMap.get(t) === 'verified');
      const anyDocRejected = docs.some((d: any) => String(d.status || '').toLowerCase() === 'rejected');
      let documentKycStatus = 'PENDING';
      if (anyDocRejected || onboardingUpper === 'DOCS_REJECTED') {
        documentKycStatus = 'REJECTED';
      } else if (
        allMandatoryVerified ||
        [
          'DOCUMENTS_APPROVED',
          'DOCUMENTS_VERIFIED',
          'VIDEO_KYC_WAITING',
          'VIDEO_KYC_RETRYING',
          'VIDEO_KYC_IN_PROGRESS',
          'VIDEO_KYC_PENDING_SCHEDULING',
          'VIDEO_KYC_SCHEDULED',
          'KYC_VERIFIED',
          'DRIVING_TEST_INTRO',
          'DRIVING_TEST_ELIGIBLE',
          'DRIVING_TEST_IN_PROGRESS',
          'DRIVING_TEST_SUBMITTED',
          'DRIVING_TEST_PENDING_APPROVAL',
          'DRIVING_TEST_RETEST_REQUIRED',
          'ONBOARDING_COMPLETED',
          'SUBSCRIPTION_ACTIVE',
          'ACTIVE',
        ].includes(onboardingUpper)
      ) {
        documentKycStatus = 'APPROVED';
      }

      // Compute real Video KYC stage status
      const kycRes = await query(
        `SELECT status, session_id FROM video_kyc_sessions WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [driverId]
      );
      const latestKyc = kycRes.rows[0];
      const latestKycStatus = String(latestKyc?.status || '').toUpperCase();
      let videoKycStageStatus = 'PENDING';
      if (
        latestKycStatus === 'COMPLETED' ||
        [
          'KYC_VERIFIED',
          'DRIVING_TEST_INTRO',
          'DRIVING_TEST_ELIGIBLE',
          'DRIVING_TEST_IN_PROGRESS',
          'DRIVING_TEST_SUBMITTED',
          'DRIVING_TEST_PENDING_APPROVAL',
          'DRIVING_TEST_RETEST_REQUIRED',
          'ONBOARDING_COMPLETED',
          'SUBSCRIPTION_ACTIVE',
          'ACTIVE',
        ].includes(onboardingUpper)
      ) {
        videoKycStageStatus = 'APPROVED';
      } else if (latestKycStatus === 'REJECTED') {
        videoKycStageStatus = 'REJECTED';
      } else if (
        ['QUEUED', 'RINGING', 'RETRYING', 'IN_CALL', 'SCHEDULED', 'PENDING_SCHEDULING'].includes(
          latestKycStatus
        )
      ) {
        videoKycStageStatus = latestKycStatus;
      }

      // Fetch latest driving test session
      const testRes = await query(
        `SELECT * FROM driving_test_sessions WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [driverId]
      );
      const latestTest = testRes.rows[0];

      const isFullyCompleted =
        ['ONBOARDING_COMPLETED', 'SUBSCRIPTION_ACTIVE', 'ACTIVE'].includes(onboardingUpper) &&
        driver.status === 'active';
      const isOfflineOnboarded =
        String(driver.signup_source || '').toLowerCase() === 'offline' && isFullyCompleted;

      return res.status(200).json({
        success: true,
        driverId,
        signupSource: driver.signup_source || null,
        isOfflineOnboarded,
        onboardingStatus: driver.onboarding_status,
        accountStatus: driver.status,
        stages: {
          registration: { status: 'COMPLETED' },
          documentKyc: { status: documentKycStatus },
          videoKyc: {
            status: isOfflineOnboarded ? 'APPROVED' : videoKycStageStatus,
            skippedOffline: isOfflineOnboarded && !latestKyc,
            sessionId: latestKyc?.session_id || null,
          },
          drivingTest: latestTest
            ? {
                sessionId: latestTest.id,
                status: latestTest.status,
                score: latestTest.drive_score,
                verdict: latestTest.auto_verdict,
                scoreBreakdown: DrivingTestController.parseJsonField(latestTest.score_breakdown),
                infractions: DrivingTestController.parseJsonField(latestTest.infractions_count),
                adminDecision: latestTest.admin_decision,
                adminNotes: latestTest.admin_notes,
              }
            : isOfflineOnboarded
              ? { status: 'COMPLETED', adminDecision: 'APPROVED', skippedOffline: true }
              : { status: 'PENDING' },
          finalApproval: {
            status: isFullyCompleted ? 'APPROVED' : latestTest?.admin_decision || 'PENDING',
          },
        },
      });
    } catch (err: any) {
      logger.error('Error in getUnifiedOnboardingStatus:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  /* ================= ADMIN CONSOLE ENDPOINTS ================= */

  /**
   * GET /api/admin/driving-tests
   */
  public static async adminListSessions(req: Request, res: Response): Promise<any> {
    try {
      const { status, adminDecision, page, limit } = req.query;
      const result = await DrivingTestRepository.listSessions({
        status: status as string,
        adminDecision: adminDecision as string,
        page: page ? Number(page) : 1,
        limit: limit ? Number(limit) : 20,
      });

      return res.status(200).json({ success: true, ...result });
    } catch (err: any) {
      logger.error('Error in adminListSessions:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  /**
   * GET /api/admin/driving-tests/:id/report
   */
  public static async adminGetSessionReport(req: Request, res: Response): Promise<any> {
    try {
      const { id } = req.params;
      const session = await DrivingTestRepository.getSessionById(id);

      if (!session) {
        return res.status(404).json({ success: false, message: 'Session not found' });
      }

      // Fetch recordings and generate pre-signed playback URLs
      const recordings = await DrivingTestRepository.getRecordingsBySession(id);
      const frontVideos = [];
      const rearVideos = [];

      for (const rec of recordings) {
        const playbackUrl = await DrivingTestService.getPlaybackUrl(rec.s3_key);
        const item = {
          segmentIndex: rec.segment_index,
          playbackUrl,
          durationMs: rec.duration_ms,
        };
        if (rec.camera_type === 'FRONT' || rec.camera_type === 'FRONT_CABIN') {
          frontVideos.push(item);
        } else {
          rearVideos.push(item);
        }
      }

      // Fetch high-frequency telemetry logs for scrubber
      const telemetry = await DrivingTestRepository.getTelemetryBySession(id);
      const flaggedEvents = telemetry
        .filter((t: any) => (t.flagged_event || t.flaggedEvent) && (t.flagged_event || t.flaggedEvent) !== 'NONE')
        .map((t: any) => ({
          timestamp: Number(t.timestamp),
          event: t.flagged_event || t.flaggedEvent,
          speedKmh: Number(t.speed_kmh ?? t.speedKmh ?? 0),
          latitude: Number(t.latitude),
          longitude: Number(t.longitude),
        }));

      return res.status(200).json({
        success: true,
        session,
        media: {
          frontVideos,
          rearVideos,
          isPurged: session.recordings_deleted,
        },
        scrubber: {
          telemetry,
          flaggedEvents,
          totalPoints: telemetry.length,
        },
      });
    } catch (err: any) {
      logger.error('Error in adminGetSessionReport:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  /**
   * POST /api/admin/driving-tests/:id/decision
   */
  public static async adminSubmitDecision(req: Request, res: Response): Promise<any> {
    try {
      const { id } = req.params;
      const { decision, notes, adminId, scoreOverride } = req.body;

      if (!['APPROVED', 'REJECTED', 'RETEST_REQUESTED'].includes(decision)) {
        return res.status(400).json({ success: false, message: 'Invalid admin decision' });
      }

      if (!notes || notes.trim().length < 4) {
        return res.status(400).json({ success: false, message: 'Review notes are required for audit trail' });
      }

      const session = await DrivingTestRepository.updateAdminDecision(id, {
        decision,
        adminId,
        notes,
        scoreOverride,
      });

      // Update driver table accordingly
      if (decision === 'APPROVED') {
        await query(
          `UPDATE drivers SET onboarding_status = 'ONBOARDING_COMPLETED', status = 'active', documents_submitted = true, kyc_status = 'VERIFIED', updated_at = NOW() WHERE id = $1`,
          [session.driver_id]
        );
        try {
          getIO().to(`driver_${session.driver_id}`).emit('ACCOUNT_STATUS_UPDATE', {
            status: 'active',
            onboarding_status: 'ONBOARDING_COMPLETED',
            kyc_status: 'VERIFIED',
            reason: 'Driving Test Approved',
            timestamp: new Date().toISOString(),
          });
        } catch {
          // best-effort: activation event failure must not block approval
        }
        NotificationService.sendNotificationToDriver(
          session.driver_id,
          'Congratulations! Account Activated',
          'Your driving test is approved and all verification stages are complete. You can now go online and accept rides!',
          {
            type: 'ACCOUNT_APPROVED',
            onboarding_status: 'ONBOARDING_COMPLETED',
          }
        ).catch((err: any) => logger.error(`Failed driving test activation notification: ${err?.message}`));
        EmailService.sendDriverWelcomeEmailIfVerified(session.driver_id).catch((err: any) =>
          logger.error(`Failed driving test welcome email: ${err?.message}`)
        );
      } else if (decision === 'RETEST_REQUESTED') {
        await query(
          `UPDATE drivers SET status = 'pending_verification', onboarding_status = 'DRIVING_TEST_RETEST_REQUIRED', updated_at = NOW() WHERE id = $1`,
          [session.driver_id]
        );
        NotificationService.sendNotificationToDriver(
          session.driver_id,
          'Driving Test Retest Required',
          notes || 'Please retake your driving assessment test to complete onboarding.',
          {
            type: 'DRIVING_TEST_RETEST_REQUIRED',
            onboarding_status: 'DRIVING_TEST_RETEST_REQUIRED',
          }
        ).catch((err: any) => logger.error(`Failed retest notification: ${err?.message}`));
      } else if (decision === 'REJECTED') {
        await query(
          `UPDATE drivers SET onboarding_status = 'REJECTED', status = 'rejected', status_reason = $2, updated_at = NOW() WHERE id = $1`,
          [session.driver_id, notes || 'Driving assessment failed']
        );
      }

      return res.status(200).json({
        success: true,
        message: `Decision recorded: ${decision}`,
        session,
      });
    } catch (err: any) {
      logger.error('Error in adminSubmitDecision:', err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }
}
