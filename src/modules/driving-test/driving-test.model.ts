/**
 * Driving Test Types & Models (PostgreSQL & TypeScript)
 */

export type CheckpointType =
  | 'START'
  | 'START_LAUNCH'
  | 'STRAIGHT_BRAKE'
  | 'ROUND_LOOP'
  | 'LEFT_TURN'
  | 'RIGHT_TURN'
  | 'TURN_LEFT'
  | 'TURN_RIGHT'
  | 'TRAFFIC_SIGNAL'
  | 'REVERSE_PARK'
  | 'REVERSE_PARKING'
  | 'FINAL_PARK'
  | 'DESTINATION';

export type DrivingSessionStatus =
  | 'INITIATED'
  | 'IN_PROGRESS'
  | 'COMPLETED'
  | 'ABORTED'
  | 'PASSED'
  | 'FAILED'
  | 'RETEST_REQUIRED';

export type AutoVerdict =
  | 'RECOMMENDED_PASS'
  | 'MANUAL_REVIEW'
  | 'RECOMMENDED_FAIL'
  | 'INSUFFICIENT_DATA'
  | 'PENDING';

export type AdminDecision = 'PENDING' | 'APPROVED' | 'REJECTED' | 'RETEST_REQUESTED';

export interface RouteCheckpoint {
  id?: string;
  sequenceOrder: number;
  checkpointType: CheckpointType;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  speedLimitKmh: number;
  voicePromptEn: string;
  voicePromptTa: string;
  mandatoryStopDurationSec: number;
  arcGates?: Array<{
    latitude: number;
    longitude: number;
    radiusMeters: number;
    reached?: boolean;
  }>;
  preStopZone?: {
    latitude: number;
    longitude: number;
    radiusMeters: number;
    mandatoryStopDurationSec: number;
  };
  reached?: boolean;
  reachedAt?: number;
  speedAtCheckpoint?: number;
  parkingSuccessful?: boolean;
}

export interface DrivingTestRoute {
  id: string;
  title: string;
  city: string;
  totalDistanceMeters: number;
  estimatedDurationMinutes: number;
  polyline: Array<[number, number]>;
  checkpoints: RouteCheckpoint[];
  isActive: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface ScoreBreakdown {
  braking: number;      // max 15
  acceleration: number; // max 10
  turning: number;      // max 15
  speed: number;        // max 15
  route: number;        // max 15
  parking: number;      // max 15
  signal: number;       // max 15
}

export interface InfractionsCount {
  harshBrakes: number;
  rapidAccels: number;
  overspeeds: number;
  signalViolations: number;
  sharpTurns?: number;
  outOfGround?: number;
  mountMoved?: number;
  mockGps?: number;
}

export interface DrivingTestSession {
  id: string;
  driverId: string;
  routeId: string;
  status: DrivingSessionStatus;
  startedAt: Date;
  completedAt?: Date;
  totalDurationSeconds: number;
  totalDistanceMeters: number;
  deviceModel?: string;
  simultaneousCameraSupported: boolean;
  driveScore?: number;
  scoreBreakdown?: ScoreBreakdown;
  autoVerdict: AutoVerdict;
  infractionsCount?: InfractionsCount;
  adminDecision: AdminDecision;
  adminReviewerId?: string;
  adminNotes?: string;
  reviewedAt?: Date;
  retentionExpiresAt: Date;
  recordingsDeleted: boolean;
  legalHold: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface DrivingTestRecording {
  id: string;
  sessionId: string;
  cameraType: 'FRONT' | 'REAR' | 'COMPOSITE';
  segmentIndex: number;
  durationMs: number;
  s3Bucket: string;
  s3Key: string;
  fileSizeBytes: number;
  checksumSha256?: string;
  isUploaded: boolean;
  isPurged: boolean;
  createdAt?: Date;
}

export interface DrivingTelemetryPoint {
  sessionId: string;
  timestamp: number;
  latitude: number;
  longitude: number;
  speedKmh: number;
  heading?: number;
  accuracy?: number;
  isMockLocation?: boolean;
  flaggedEvent?:
    | 'HARSH_BRAKE'
    | 'RAPID_ACCEL'
    | 'OVERSPEED'
    | 'SHARP_TURN'
    | 'OUT_OF_GROUND'
    | 'MOUNT_MOVED'
    | 'MOCK_GPS_DETECTED'
    | 'GPS_ACCURACY_POOR'
    | 'CHECKPOINT_REACHED'
    | 'CHECKPOINT'
    | 'GPS_LOST'
    | 'NONE';
}
