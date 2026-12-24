declare const jest: any;

jest.mock('../shared/database', () => ({
  query: jest.fn(),
  getClient: jest.fn(),
}));

jest.mock('../modules/s3/s3.service', () => ({
  s3Service: {
    getUploadUrl: jest.fn(),
    getReadUrl: jest.fn(),
    deleteFile: jest.fn(),
  },
}));

import { DrivingTestService } from '../modules/driving-test/driving-test.service';
import type { RouteCheckpoint } from '../modules/driving-test/driving-test.model';

const buildEmptyGroundCheckpoints = (overrides: Partial<Record<string, Partial<RouteCheckpoint>>> = {}): RouteCheckpoint[] => [
  {
    id: 'ground_step_1_start',
    sequenceOrder: 1,
    checkpointType: 'START_LAUNCH',
    latitude: 13.0827,
    longitude: 80.2707,
    radiusMeters: 7,
    speedLimitKmh: 18,
    voicePromptEn: 'Start',
    voicePromptTa: 'Start',
    mandatoryStopDurationSec: 0,
    reached: true,
    ...overrides.START_LAUNCH,
  },
  {
    id: 'ground_step_2_brake',
    sequenceOrder: 2,
    checkpointType: 'STRAIGHT_BRAKE',
    latitude: 13.0829,
    longitude: 80.2707,
    radiusMeters: 6.5,
    speedLimitKmh: 25,
    voicePromptEn: 'Brake',
    voicePromptTa: 'Brake',
    mandatoryStopDurationSec: 3,
    reached: true,
    ...overrides.STRAIGHT_BRAKE,
  },
  {
    id: 'ground_step_3_round',
    sequenceOrder: 3,
    checkpointType: 'ROUND_LOOP',
    latitude: 13.0828,
    longitude: 80.2709,
    radiusMeters: 7,
    speedLimitKmh: 18,
    voicePromptEn: 'Round',
    voicePromptTa: 'Round',
    mandatoryStopDurationSec: 0,
    reached: true,
    arcGates: [
      { latitude: 13.08285, longitude: 80.2708, radiusMeters: 6.5, reached: true },
      { latitude: 13.0829, longitude: 80.2709, radiusMeters: 6.5, reached: true },
      { latitude: 13.0828, longitude: 80.2710, radiusMeters: 6.5, reached: true },
    ],
    ...overrides.ROUND_LOOP,
  },
  {
    id: 'ground_step_4_reverse',
    sequenceOrder: 4,
    checkpointType: 'REVERSE_PARK',
    latitude: 13.0826,
    longitude: 80.2708,
    radiusMeters: 6,
    speedLimitKmh: 12,
    voicePromptEn: 'Reverse',
    voicePromptTa: 'Reverse',
    mandatoryStopDurationSec: 5,
    reached: true,
    ...overrides.REVERSE_PARK,
  },
  {
    id: 'ground_step_5_final',
    sequenceOrder: 5,
    checkpointType: 'FINAL_PARK',
    latitude: 13.0827,
    longitude: 80.2707,
    radiusMeters: 6.5,
    speedLimitKmh: 15,
    voicePromptEn: 'Final',
    voicePromptTa: 'Final',
    mandatoryStopDurationSec: 3,
    reached: true,
    ...overrides.FINAL_PARK,
  },
];

describe('DrivingTestService.calculateScore', () => {
  it('scores a clean 5-step Empty Ground test (even < 60s & < 20 telemetry points) at 100/100', () => {
    const telemetry = Array.from({ length: 12 }, (_, idx) => ({
      timestamp: 1700000000000 + idx * 3000,
      latitude: 13.0827 + idx * 0.00005,
      longitude: 80.2707 + idx * 0.00003,
      speed_kmh: 14,
      flagged_event: 'NONE',
    }));

    const result = DrivingTestService.calculateScore(
      telemetry,
      buildEmptyGroundCheckpoints(),
      38,
      95,
      [],
      'EMPTY_GROUND'
    );

    expect(result.autoVerdict).toBe('RECOMMENDED_PASS');
    expect(result.driveScore).toBe(100);
    expect(result.scoreBreakdown).toEqual({
      braking: 15,
      acceleration: 10,
      turning: 15,
      speed: 15,
      route: 15,
      parking: 15,
      signal: 15,
    });
    const sum = Object.values(result.scoreBreakdown).reduce((a, b) => a + b, 0);
    expect(sum).toBe(result.driveScore);
  });

  it('deduplicates repeated raw telemetry flags & eventsSummary within cooldown windows', () => {
    const baseTs = 1700000000000;
    const telemetry = [
      { timestamp: baseTs + 1000, latitude: 13.0827, longitude: 80.2707, speed_kmh: 31, flagged_event: 'OVERSPEED' },
      { timestamp: baseTs + 2000, latitude: 13.0828, longitude: 80.2707, speed_kmh: 32, flagged_event: 'OVERSPEED' },
      { timestamp: baseTs + 3000, latitude: 13.0829, longitude: 80.2707, speed_kmh: 30, flagged_event: 'OVERSPEED' },
      { timestamp: baseTs + 4000, latitude: 13.0830, longitude: 80.2707, speed_kmh: 10, flagged_event: 'HARSH_BRAKE' },
      { timestamp: baseTs + 5000, latitude: 13.0831, longitude: 80.2707, speed_kmh: 5, flagged_event: 'HARSH_BRAKE' },
    ];
    const eventsSummary = [
      { type: 'OVERSPEED', timestamp: baseTs + 1000, speedKmh: 31 },
      { type: 'HARSH_BRAKE', timestamp: baseTs + 4000, speedKmh: 10 },
      { type: 'SHARP_TURN', timestamp: baseTs + 7000, speedKmh: 12 },
    ];

    const result = DrivingTestService.calculateScore(
      telemetry,
      buildEmptyGroundCheckpoints(),
      45,
      110,
      eventsSummary,
      'EMPTY_GROUND'
    );

    expect(result.infractions.overspeeds).toBe(1);
    expect(result.infractions.harshBrakes).toBe(1);
    expect(result.infractions.sharpTurns).toBe(1);
    expect(result.scoreBreakdown.speed).toBe(12);
    expect(result.scoreBreakdown.braking).toBe(12);
    expect(result.scoreBreakdown.turning).toBe(12);
    expect(result.driveScore).toBe(91);
    const sum = Object.values(result.scoreBreakdown).reduce((a, b) => a + b, 0);
    expect(sum).toBe(result.driveScore);
  });

  it('penalizes missed reverse parking, missed arc gates, and out-of-ground boundary exits', () => {
    const baseTs = 1700000000000;
    const telemetry = Array.from({ length: 10 }, (_, idx) => ({
      timestamp: baseTs + idx * 2000,
      latitude: 13.0827 + idx * 0.00004,
      longitude: 80.2707,
      speed_kmh: 15,
      flagged_event: 'NONE',
    }));
    const checkpoints = buildEmptyGroundCheckpoints({
      ROUND_LOOP: {
        reached: true,
        arcGates: [
          { latitude: 13.0828, longitude: 80.2708, radiusMeters: 6.5, reached: true },
          { latitude: 13.0829, longitude: 80.2709, radiusMeters: 6.5, reached: false },
          { latitude: 13.0828, longitude: 80.2710, radiusMeters: 6.5, reached: false },
        ],
      },
      REVERSE_PARK: { reached: false },
    });
    const eventsSummary = [{ type: 'OUT_OF_GROUND', timestamp: baseTs + 6000, speedKmh: 16 }];

    const result = DrivingTestService.calculateScore(
      telemetry,
      checkpoints,
      50,
      80,
      eventsSummary,
      'EMPTY_GROUND'
    );

    expect(result.scoreBreakdown.turning).toBe(11);
    expect(result.scoreBreakdown.parking).toBe(3);
    expect(result.scoreBreakdown.route).toBe(9);
    expect(result.scoreBreakdown.signal).toBe(11);
    expect(result.autoVerdict).toBe('MANUAL_REVIEW');
    const sum = Object.values(result.scoreBreakdown).reduce((a, b) => a + b, 0);
    expect(sum).toBe(result.driveScore);
  });

  it('returns INSUFFICIENT_DATA when test aborted immediately with no progress', () => {
    const result = DrivingTestService.calculateScore([], [], 2, 0, [], 'EMPTY_GROUND');
    expect(result.autoVerdict).toBe('INSUFFICIENT_DATA');
    expect(result.driveScore).toBe(0);
    expect(Object.values(result.scoreBreakdown).every((v) => v === 0)).toBe(true);
  });

  it('evaluates legacy ROAD_ROUTE traffic signal violations properly', () => {
    const baseTs = 1700000000000;
    const telemetry = Array.from({ length: 25 }, (_, i) => ({
      timestamp: baseTs + i * 3000,
      latitude: 13.0827 + i * 0.0001,
      longitude: 80.2707 + i * 0.0001,
      speed_kmh: 28,
      flagged_event: 'NONE',
    }));
    const roadCheckpoints: RouteCheckpoint[] = [
      {
        sequenceOrder: 1,
        checkpointType: 'START',
        latitude: 13.0827,
        longitude: 80.2707,
        radiusMeters: 30,
        speedLimitKmh: 40,
        voicePromptEn: 'Start',
        voicePromptTa: 'Start',
        mandatoryStopDurationSec: 0,
        reached: true,
      },
      {
        sequenceOrder: 2,
        checkpointType: 'TRAFFIC_SIGNAL',
        latitude: 13.088,
        longitude: 80.275,
        radiusMeters: 20,
        speedLimitKmh: 30,
        voicePromptEn: 'Signal',
        voicePromptTa: 'Signal',
        mandatoryStopDurationSec: 5,
        reached: true,
        speedAtCheckpoint: 22,
      },
    ];

    const result = DrivingTestService.calculateScore(telemetry, roadCheckpoints, 120, 800);
    expect(result.infractions.signalViolations).toBe(1);
    expect(result.scoreBreakdown.signal).toBe(5);
    expect(result.driveScore).toBe(90);
    expect(result.autoVerdict).toBe('MANUAL_REVIEW');
  });
});
