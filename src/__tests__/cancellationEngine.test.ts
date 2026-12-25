import fs from 'fs';
import path from 'path';
import {
  evaluateCancellation,
  stageFromStatus,
} from '../modules/finance/cancellation-policy.engine';
import { CancellationPolicyRules } from '../modules/finance/finance.model';

declare const jest: any;

// The policy exactly as the Phase 1 migration seeds it.
const migration = fs.readFileSync(
  path.join(__dirname, '../database/migrations/20261224000004_finance_core.sql'),
  'utf8'
);
const SEED: CancellationPolicyRules = JSON.parse(migration.split('$json$')[1]);

const NOW = new Date('2026-12-24T10:00:00Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

const run = (over: Partial<Parameters<typeof evaluateCancellation>[0]>, rules = SEED) =>
  evaluateCancellation(
    {
      previousStatus: 'ARRIVED',
      cancelledBy: 'USER',
      cancelReason: 'CHANGED_MY_MIND',
      hasDriver: true,
      acceptedAt: minutesAgo(10),
      cancelledAt: NOW,
      ...over,
    },
    rules
  );

describe('stageFromStatus', () => {
  const cases: [string, string][] = [
    ['REQUESTED', 'BEFORE_ACCEPT'],
    ['ASSIGNED', 'BEFORE_ACCEPT'],
    ['ACCEPTED', 'AFTER_ACCEPT'],
    ['ARRIVING', 'AFTER_ACCEPT'],
    ['ARRIVED', 'AFTER_ARRIVAL'],
    ['VERIFICATION_PENDING', 'AFTER_ARRIVAL'],
    ['LIVE', 'MID_TRIP'],
    ['WAITING', 'MID_TRIP'],
    ['DAY_HALT', 'MID_TRIP'],
  ];
  for (const [status, stage] of cases) {
    it(`${status} -> ${stage}`, () => {
      expect(stageFromStatus(status)).toBe(stage);
    });
  }
});

describe('evaluateCancellation with the seeded policy', () => {
  it('customer cancels after the driver arrived: ₹70 fee, all ₹70 to the driver', () => {
    expect(run({})).toMatchObject({
      stage: 'AFTER_ARRIVAL',
      feeParty: 'CUSTOMER',
      feePaise: 7000,
      decision: 'AUTO_APPROVED',
      driverCompensationPaise: 7000,
    });
  });

  it('customer cancels before acceptance: free', () => {
    expect(run({ previousStatus: 'REQUESTED', hasDriver: false })).toMatchObject({
      feePaise: 0,
      decision: 'NO_FEE',
    });
    expect(run({ previousStatus: 'ASSIGNED' })).toMatchObject({
      stage: 'BEFORE_ACCEPT',
      feePaise: 0,
      decision: 'NO_FEE',
    });
  });

  it('customer cancels within 2 minutes of acceptance: free window', () => {
    expect(run({ previousStatus: 'ACCEPTED', acceptedAt: minutesAgo(1) })).toMatchObject({
      feePaise: 0,
      decision: 'NO_FEE',
      rule: 'free_window',
      stageFeePaise: 2000,
    });
  });

  it('customer cancels after the free window: ₹20, no driver share (only after arrival)', () => {
    expect(run({ previousStatus: 'ARRIVING', acceptedAt: minutesAgo(5) })).toMatchObject({
      stage: 'AFTER_ACCEPT',
      feePaise: 2000,
      decision: 'AUTO_APPROVED',
      driverCompensationPaise: 0,
    });
  });

  it('customer cancel caused by the driver is penalty-free', () => {
    expect(run({ cancelReason: 'DRIVER_BEHAVIOR' })).toMatchObject({
      feePaise: 0,
      decision: 'NO_FEE',
      rule: 'penalty_free_reason',
    });
  });

  it('customer emergency goes to admin review with the fee shown', () => {
    expect(run({ cancelReason: 'PERSONAL_EMERGENCY' })).toMatchObject({
      feePaise: 7000,
      decision: 'NEEDS_REVIEW',
    });
  });

  it('driver cancels after accepting: ₹50 driver penalty, no compensation', () => {
    expect(
      run({ cancelledBy: 'DRIVER', previousStatus: 'ACCEPTED', cancelReason: 'PICKUP_TOO_FAR' })
    ).toMatchObject({
      feeParty: 'DRIVER',
      feePaise: 5000,
      decision: 'AUTO_APPROVED',
      driverCompensationPaise: 0,
    });
  });

  it('driver cancels because the rider did not respond: penalty-free', () => {
    expect(run({ cancelledBy: 'DRIVER', cancelReason: 'RIDER_NOT_RESPONDING' })).toMatchObject({
      decision: 'NO_FEE',
    });
  });

  it('driver breakdown goes to review', () => {
    expect(run({ cancelledBy: 'DRIVER', cancelReason: 'CAR_BREAKDOWN' })).toMatchObject({
      feePaise: 5000,
      decision: 'NEEDS_REVIEW',
    });
  });

  it('mid-trip cancellations always go to review, amount set by admin', () => {
    expect(run({ previousStatus: 'LIVE' })).toMatchObject({
      stage: 'MID_TRIP',
      feePaise: 0,
      decision: 'NEEDS_REVIEW',
    });
  });

  it('admin and system cancellations never charge', () => {
    expect(run({ cancelledBy: 'ADMIN' })).toMatchObject({
      feeParty: 'NONE',
      feePaise: 0,
      decision: 'NO_FEE',
    });
    expect(run({ cancelledBy: 'SYSTEM' })).toMatchObject({
      feeParty: 'NONE',
      feePaise: 0,
      decision: 'NO_FEE',
    });
  });

  it('auto approval switched off sends every fee to review', () => {
    expect(run({}, { ...SEED, auto_approve: false })).toMatchObject({
      feePaise: 7000,
      decision: 'NEEDS_REVIEW',
    });
  });

  it('ignores broken amounts in a policy instead of charging them', () => {
    const broken = {
      ...SEED,
      customer: { ...SEED.customer, fees_paise: { AFTER_ARRIVAL: -500 } },
    } as any;
    expect(run({}, broken)).toMatchObject({ feePaise: 0, decision: 'NO_FEE' });
  });
});

describe('CancellationFeeService', () => {
  const mockQuery = jest.fn();
  const mockClientQuery = jest.fn();
  const mockRelease = jest.fn();
  jest.mock('../shared/database', () => ({
    query: (...a: any[]) => mockQuery(...a),
    getClient: async () => ({
      query: (...a: any[]) => mockClientQuery(...a),
      release: mockRelease,
    }),
  }));

  beforeEach(() => {
    jest.resetModules();
    mockQuery.mockReset();
    mockClientQuery.mockReset().mockResolvedValue({ rows: [] });
    mockRelease.mockReset();
  });

  const load = () => {
    const { FinanceConfigService } = require('../modules/finance/finance-config.service');
    FinanceConfigService.clearCache();
    return require('../modules/finance/cancellation-fee.service').CancellationFeeService;
  };

  const input = {
    tripId: 't1',
    userId: 'u1',
    driverId: 'd1',
    previousStatus: 'ARRIVED',
    cancelledBy: 'USER' as const,
    cancelReason: 'CHANGED_MY_MIND',
    tripCancelled: true,
    idempotencyKey: 'cancel:t1',
  };

  it('records in SHADOW mode with the policy version, creates no penalty, and never throws from recordSafely', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ value: { enforcement_mode: 'SHADOW' } }] })
      .mockResolvedValueOnce({ rows: [{ id: 'p1', version: 1, rules: SEED }] });
    mockClientQuery.mockImplementation(async (sql: string) =>
      sql.includes('INSERT INTO ride_cancellations')
        ? {
            rows: [
              {
                id: 'rc1',
                enforcement_mode: 'SHADOW',
                decision: 'AUTO_APPROVED',
                fee_party: 'CUSTOMER',
              },
            ],
          }
        : { rows: [] }
    );
    const svc = load();
    await expect(svc.record(input)).resolves.toEqual({
      recorded: true,
      id: 'rc1',
      penalty: null,
      refund: null,
    });

    const sqls = mockClientQuery.mock.calls.map((c: any[]) =>
      String(c[0]).trim().split(/\s+/).slice(0, 3).join(' ')
    );
    expect(sqls).toEqual(['BEGIN', 'INSERT INTO ride_cancellations', 'COMMIT']);
    const params = mockClientQuery.mock.calls[1][1];
    expect(params).toEqual(
      expect.arrayContaining([
        'AFTER_ARRIVAL',
        'p1',
        1,
        'CUSTOMER',
        7000,
        'AUTO_APPROVED',
        'SHADOW',
        'cancel:t1',
      ])
    );
    expect(mockRelease).toHaveBeenCalled();

    mockQuery.mockReset().mockRejectedValue(new Error('db down'));
    await expect(load().recordSafely(input)).resolves.toBeUndefined();
  });

  it('rolls back when the insert fails', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ value: { enforcement_mode: 'ENFORCE' } }] })
      .mockResolvedValueOnce({ rows: [{ id: 'p1', version: 1, rules: SEED }] });
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO ride_cancellations')) throw new Error('boom');
      return { rows: [] };
    });
    await expect(load().record(input)).rejects.toThrow('boom');
    expect(mockClientQuery.mock.calls.map((c: any[]) => c[0])).toContain('ROLLBACK');
    expect(mockRelease).toHaveBeenCalled();
  });

  it('records nothing when finance is OFF', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ value: { enforcement_mode: 'OFF' } }] });
    await expect(load().record(input)).resolves.toEqual({ recorded: false });
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});
