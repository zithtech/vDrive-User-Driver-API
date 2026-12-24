import { s3Service } from '../s3/s3.service';
import { logger } from '../../shared/logger';
import { DrivingTestRepository } from './driving-test.repository';
import {
  ScoreBreakdown,
  InfractionsCount,
  AutoVerdict,
  AdminDecision,
  RouteCheckpoint,
} from './driving-test.model';

export interface SummaryEvent {
  id?: string;
  type?: string;
  event?: string;
  timestamp?: number;
  speedKmh?: number;
  details?: string;
}

const EMPTY_GROUND_TYPES = new Set([
  'START_LAUNCH',
  'STRAIGHT_BRAKE',
  'ROUND_LOOP',
  'FINAL_PARK',
]);

const clamp = (val: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, val));

const normalizeTimestampMs = (rawTs: unknown): number | null => {
  const num = Number(rawTs);
  if (!Number.isFinite(num) || num <= 0) return null;
  // Convert epoch seconds (1e8..1e10) to ms; relative timestamps pass through
  if (num >= 1e8 && num < 1e10) return num * 1000;
  return num;
};

const haversineMeters = (lat1: number, lon1: number, lat2: number, lon2: number): number => {
  const R = 6371e3;
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const dPhi = ((lat2 - lat1) * Math.PI) / 180;
  const dLam = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dPhi / 2) * Math.sin(dPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLam / 2) * Math.sin(dLam / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

export class DrivingTestService {
  private static countDebouncedEvents(
    telemetryLogs: any[],
    eventsSummary: SummaryEvent[],
    eventTypes: string[],
    cooldownMs: number
  ): number {
    const typeSet = new Set(eventTypes.map((t) => t.toUpperCase()));
    const timestamps: number[] = [];
    let untimedCount = 0;

    for (const pt of telemetryLogs || []) {
      const evt = String(pt?.flagged_event || pt?.flaggedEvent || '').toUpperCase();
      if (!typeSet.has(evt)) continue;
      const ts = normalizeTimestampMs(pt?.timestamp);
      if (ts !== null) timestamps.push(ts);
      else untimedCount++;
    }

    for (const ev of eventsSummary || []) {
      const evt = String(ev?.type || ev?.event || '').toUpperCase();
      if (!typeSet.has(evt)) continue;
      const ts = normalizeTimestampMs(ev?.timestamp);
      if (ts !== null) timestamps.push(ts);
      else untimedCount++;
    }

    timestamps.sort((a, b) => a - b);
    let episodes = 0;
    let lastIncluded = -Infinity;
    for (const ts of timestamps) {
      if (ts - lastIncluded >= cooldownMs) {
        episodes++;
        lastIncluded = ts;
      }
    }

    return episodes + (timestamps.length === 0 ? untimedCount : 0);
  }

  private static computeDistanceFromTelemetry(telemetryLogs: any[]): number {
    if (!Array.isArray(telemetryLogs) || telemetryLogs.length < 2) return 0;
    let total = 0;
    let prev: { lat: number; lng: number } | null = null;
    for (const pt of telemetryLogs) {
      const lat = Number(pt?.latitude ?? pt?.lat);
      const lng = Number(pt?.longitude ?? pt?.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;
      if (prev) {
        const seg = haversineMeters(prev.lat, prev.lng, lat, lng);
        if (seg >= 0.5 && seg <= 50) {
          total += seg;
        }
      }
      prev = { lat, lng };
    }
    return Math.round(total);
  }

  /**
   * Automated Drive Score Engine: evaluates session telemetry, eventsSummary, and checkpoints
   * across both Empty Ground (5-step) and Road Route (6-step) assessments.
   */
  public static calculateScore(
    telemetryLogs: any[],
    checkpoints: RouteCheckpoint[],
    totalDurationSeconds: number,
    totalDistanceMeters: number,
    eventsSummary: SummaryEvent[] = [],
    testMode?: string
  ): {
    driveScore: number;
    scoreBreakdown: ScoreBreakdown;
    autoVerdict: AutoVerdict;
    infractions: InfractionsCount;
    computedDistanceMeters: number;
    notes: string;
  } {
    const safeCheckpoints = Array.isArray(checkpoints) ? checkpoints : [];
    const safeTelemetry = Array.isArray(telemetryLogs) ? telemetryLogs : [];
    const safeEvents = Array.isArray(eventsSummary) ? eventsSummary : [];
    const safeDurationSec = Number.isFinite(Number(totalDurationSeconds))
      ? Math.max(0, Math.round(Number(totalDurationSeconds)))
      : 0;
    const telemetryDistance = this.computeDistanceFromTelemetry(safeTelemetry);
    const computedDistanceMeters =
      Number.isFinite(Number(totalDistanceMeters)) && Number(totalDistanceMeters) > 0
        ? Math.round(Number(totalDistanceMeters))
        : telemetryDistance;

    const reachedCheckpoints = safeCheckpoints.filter((cp) => Boolean(cp?.reached)).length;
    const isEmptyGround =
      testMode === 'EMPTY_GROUND' ||
      safeCheckpoints.some((cp) =>
        EMPTY_GROUND_TYPES.has(String(cp?.checkpointType || '').toUpperCase())
      );

    const hasInsufficientData =
      safeDurationSec < 5 ||
      (safeTelemetry.length < 3 && reachedCheckpoints === 0 && safeEvents.length === 0) ||
      (!isEmptyGround &&
        safeCheckpoints.length === 0 &&
        (safeTelemetry.length < 10 || safeDurationSec < 20));

    if (hasInsufficientData) {
      return {
        driveScore: 0,
        scoreBreakdown: {
          braking: 0,
          acceleration: 0,
          turning: 0,
          speed: 0,
          route: 0,
          parking: 0,
          signal: 0,
        },
        autoVerdict: 'INSUFFICIENT_DATA',
        infractions: {
          harshBrakes: 0,
          rapidAccels: 0,
          overspeeds: 0,
          signalViolations: 0,
          sharpTurns: 0,
          outOfGround: 0,
          mountMoved: 0,
          mockGps: 0,
        },
        computedDistanceMeters,
        notes: 'Session telemetry data was insufficient or GPS signal was lost.',
      };
    }

    // 1. Debounced infraction incident counts (deduplicated across telemetry & eventsSummary)
    const harshBrakes = this.countDebouncedEvents(safeTelemetry, safeEvents, ['HARSH_BRAKE'], 5000);
    const rapidAccels = this.countDebouncedEvents(safeTelemetry, safeEvents, ['RAPID_ACCEL'], 5000);
    let overspeeds = this.countDebouncedEvents(
      safeTelemetry,
      safeEvents,
      ['OVERSPEED', 'SPEED_LIMIT_BREACH'],
      10000
    );
    const sharpTurns = this.countDebouncedEvents(safeTelemetry, safeEvents, ['SHARP_TURN'], 8000);
    const outOfGround = this.countDebouncedEvents(
      safeTelemetry,
      safeEvents,
      ['OUT_OF_GROUND', 'ROUTE_DEVIATION'],
      10000
    );
    const mountMoved = this.countDebouncedEvents(
      safeTelemetry,
      safeEvents,
      ['MOUNT_MOVED', 'PHONE_HANDLING'],
      12000
    );
    const flaggedMockGps = this.countDebouncedEvents(
      safeTelemetry,
      safeEvents,
      ['MOCK_GPS_DETECTED'],
      15000
    );
    const hasRawMockPoint = safeTelemetry.some(
      (pt) => Boolean(pt?.isMockLocation) || Boolean(pt?.is_mock_location)
    );
    const mockGps = Math.max(flaggedMockGps, hasRawMockPoint ? 1 : 0);

    // Fallback overspeed detection if raw speeds exceeded Empty Ground hard limit (25 + 3 km/h)
    if (isEmptyGround && overspeeds === 0) {
      const highSpeedTimestamps = safeTelemetry
        .filter((pt) => Number(pt?.speed_kmh ?? pt?.speedKmh ?? 0) > 28)
        .map((pt) => normalizeTimestampMs(pt?.timestamp))
        .filter((ts): ts is number => ts !== null)
        .sort((a, b) => a - b);
      let lastSpeedTs = -Infinity;
      for (const ts of highSpeedTimestamps) {
        if (ts - lastSpeedTs >= 10000) {
          overspeeds++;
          lastSpeedTs = ts;
        }
      }
      if (overspeeds === 0 && safeTelemetry.some((pt) => Number(pt?.speed_kmh ?? pt?.speedKmh ?? 0) > 28)) {
        overspeeds = 1;
      }
    }

    let signalViolations = this.countDebouncedEvents(
      safeTelemetry,
      safeEvents,
      ['SIGNAL_STOP_BREACH'],
      10000
    );

    // 2. Compute category scores (total max = 100)
    // 2a. Braking Control (max 15)
    let braking = 15 - harshBrakes * 3;
    const brakeCp = safeCheckpoints.find(
      (cp) => String(cp?.checkpointType || '').toUpperCase() === 'STRAIGHT_BRAKE'
    );
    if (brakeCp && !brakeCp.reached) {
      braking -= 8;
    }
    braking = clamp(Math.round(braking), 0, 15);

    // 2b. Acceleration Smoothness (max 10)
    let acceleration = 10 - rapidAccels * 2;
    const launchCp = safeCheckpoints.find(
      (cp) => String(cp?.checkpointType || '').toUpperCase() === 'START_LAUNCH'
    );
    if (launchCp && !launchCp.reached) {
      acceleration -= 5;
    }
    acceleration = clamp(Math.round(acceleration), 0, 10);

    // 2c. Turning & Steering Control (max 15)
    let turning = 15 - sharpTurns * 3;
    const roundCp = safeCheckpoints.find(
      (cp) => String(cp?.checkpointType || '').toUpperCase() === 'ROUND_LOOP'
    );
    if (roundCp) {
      if (!roundCp.reached) {
        turning -= 8;
      }
      if (Array.isArray(roundCp.arcGates) && roundCp.arcGates.length > 0) {
        const missedGates = roundCp.arcGates.filter((g) => !g?.reached).length;
        turning -= missedGates * 2;
      }
    } else {
      const missedTurns = safeCheckpoints.filter((cp) => {
        const t = String(cp?.checkpointType || '').toUpperCase();
        return (
          (t === 'LEFT_TURN' || t === 'RIGHT_TURN' || t === 'TURN_LEFT' || t === 'TURN_RIGHT') &&
          !cp?.reached
        );
      }).length;
      turning -= missedTurns * 4;
    }
    turning = clamp(Math.round(turning), 0, 15);

    // 2d. Speed Limit Adherence (max 15)
    const speed = clamp(Math.round(15 - overspeeds * 3), 0, 15);

    // 2e. Route / Ground Boundary Compliance (max 15)
    let route = 15;
    if (safeCheckpoints.length > 0) {
      const missedCount = safeCheckpoints.length - reachedCheckpoints;
      route -= Math.round((missedCount / safeCheckpoints.length) * 10);
    }
    route -= outOfGround * 4;
    route -= mountMoved * 3;
    if (mockGps > 0) {
      route = 0;
    }
    route = clamp(Math.round(route), 0, 15);

    // 2f. Reverse Parking Test (max 15)
    let parking = 15;
    const reverseCp = safeCheckpoints.find((cp) => {
      const t = String(cp?.checkpointType || '').toUpperCase();
      return t === 'REVERSE_PARK' || t === 'REVERSE_PARKING';
    });
    if (reverseCp) {
      if (!reverseCp.reached) {
        parking -= 12;
      } else if (reverseCp.parkingSuccessful === false) {
        parking -= 7;
      }
    }
    const finalParkCp = safeCheckpoints.find((cp) => {
      const t = String(cp?.checkpointType || '').toUpperCase();
      return t === 'FINAL_PARK' || t === 'DESTINATION';
    });
    if (finalParkCp && !finalParkCp.reached) {
      parking -= 5;
    }
    parking = clamp(Math.round(parking), 0, 15);

    // 2g. Traffic Signal / Step Flow & Hold Discipline (max 15)
    let signal = 15 - signalViolations * 10;
    const trafficSignalCps = safeCheckpoints.filter(
      (cp) => String(cp?.checkpointType || '').toUpperCase() === 'TRAFFIC_SIGNAL'
    );
    if (trafficSignalCps.length > 0) {
      for (const cp of trafficSignalCps) {
        if (!cp.reached) {
          signal -= 8;
        } else if (cp.speedAtCheckpoint && cp.speedAtCheckpoint > 5) {
          signalViolations++;
          signal -= 10;
        }
      }
    } else {
      // Empty Ground: evaluate mandatory hold-steady stops, zero-touch compliance, and real movement
      const mandatoryHoldCps = safeCheckpoints.filter(
        (cp) => Number(cp?.mandatoryStopDurationSec || 0) > 0
      );
      for (const cp of mandatoryHoldCps) {
        if (!cp.reached) {
          signal -= 4;
        }
      }
      signal -= mountMoved * 3;
      if (safeCheckpoints.length >= 3 && reachedCheckpoints >= 3 && computedDistanceMeters < 15) {
        signal -= 5;
      }
    }
    if (mockGps > 0) {
      signal = 0;
    }
    signal = clamp(Math.round(signal), 0, 15);

    const driveScore = clamp(
      Math.round(braking + acceleration + turning + speed + route + parking + signal),
      0,
      100
    );

    let autoVerdict: AutoVerdict = 'MANUAL_REVIEW';
    if (mockGps > 0 || driveScore < 60 || signalViolations > 1 || outOfGround > 2) {
      autoVerdict = 'RECOMMENDED_FAIL';
    } else if (driveScore >= 80 && signalViolations === 0 && outOfGround === 0) {
      autoVerdict = 'RECOMMENDED_PASS';
    }

    const totalCheckpoints = safeCheckpoints.length;
    return {
      driveScore,
      scoreBreakdown: {
        braking,
        acceleration,
        turning,
        speed,
        route,
        parking,
        signal,
      },
      autoVerdict,
      infractions: {
        harshBrakes,
        rapidAccels,
        overspeeds,
        signalViolations,
        sharpTurns,
        outOfGround,
        mountMoved,
        mockGps,
      },
      computedDistanceMeters,
      notes: `Automated analysis completed (${isEmptyGround ? 'Empty Ground' : 'Route'}): ${harshBrakes} harsh brakes, ${rapidAccels} rapid accels, ${overspeeds} overspeeds, ${sharpTurns} sharp turns, ${outOfGround} boundary exits, ${reachedCheckpoints}/${totalCheckpoints} steps completed.`,
    };
  }

  /**
   * Pre-signed S3 upload URL for a 60s video chunk
   */
  public static async getChunkUploadUrl(
    sessionId: string,
    cameraType: string,
    segmentIndex: number,
    contentType: string = 'video/mp4'
  ): Promise<{ uploadUrl: string; fileUrl: string; key: string }> {
    const key = `driving-tests/${sessionId}/${cameraType.toLowerCase()}_segment_${segmentIndex.toString().padStart(4, '0')}.mp4`;
    // 20 minutes expiration
    return await s3Service.getUploadUrl(key, contentType, 1200);
  }

  /**
   * Generates a pre-signed playback URL for video review
   */
  public static async getPlaybackUrl(s3Key: string): Promise<string> {
    try {
      return await s3Service.getReadUrl(s3Key, 3600);
    } catch (err) {
      logger.warn(`Could not sign playback URL for ${s3Key}, returning fallback`);
      return s3Key;
    }
  }

  /**
   * Daily purge routine for expired video recordings
   */
  public static async purgeExpiredRecordings(): Promise<{ purgedCount: number; bytesFreed: number }> {
    logger.info('[DrivingTestService] Starting daily video retention purge...');
    const expiredSessions = await DrivingTestRepository.getExpiredSessionsForPurge();

    let totalPurged = 0;
    let totalBytes = 0;

    for (const session of expiredSessions) {
      try {
        const recordings = await DrivingTestRepository.getRecordingsBySession(session.id);
        for (const rec of recordings) {
          if (!rec.is_purged && rec.s3_key && rec.s3_key !== '[PURGED_BY_POLICY]') {
            await s3Service.deleteFile(rec.s3_key);
            totalBytes += Number(rec.file_size_bytes || 0);
          }
        }

        await DrivingTestRepository.markRecordingsPurged(
          session.id,
          session.driver_id,
          recordings.length,
          totalBytes
        );
        totalPurged++;
      } catch (err) {
        logger.error(`Error purging videos for session ${session.id}:`, err);
      }
    }

    logger.info(`[DrivingTestService] Retention purge finished. Purged ${totalPurged} sessions.`);
    return { purgedCount: totalPurged, bytesFreed: totalBytes };
  }
}
