import { activeSeconds, calculateFinalFare, rideFarePaise, type LockedRates } from '../modules/trip-pricing/fareEngine';

// Same examples as vdrive-admin-BE src/__tests__/ridePricing.engine.test.ts — keep both formulas identical.
const rates: LockedRates = { hourly_rate_paise: 6000, pickup_rate_paise_per_min: 100, day_halt_enabled: true, day_halt_amount_paise: 50000 };
const base = { pickup_fare_paise: 0, ride_seconds: 0, halt_amounts_paise: [] as number[], tax_percentages: [] as number[], discount_paise: 0 };

describe('Trip fare engine (booking API copy)', () => {
  const exact: [number, number][] = [
    [40 * 60, 4000],
    [40 * 60 + 30, 4050], // 40 min 30 s = ₹40.50
    [45 * 60 + 15, 4525], // 45 min 15 s = ₹45.25
    [60 * 60 + 30, 6050],
    [90 * 60, 9000],
  ];
  for (const [secs, paise] of exact) {
    it(`${secs}s of ride costs ${paise} paise`, () => {
      expect(rideFarePaise(secs, 6000)).toBe(paise);
    });
  }

  it('60 min ride + 30 min normal waiting = ₹90 (waiting is ride time)', () => {
    expect(calculateFinalFare({ ...base, ride_seconds: 90 * 60 }, rates).payable_paise).toBe(9000);
  });

  it('spec example: ₹15 locked pickup + 210 min active + one halt', () => {
    const f = calculateFinalFare({ ...base, pickup_fare_paise: 1500, ride_seconds: 210 * 60, halt_amounts_paise: [50000] }, rates);
    expect(f).toMatchObject({ pickup_fare_paise: 1500, ride_fare_paise: 21000, day_halt_fare_paise: 50000, payable_paise: 72500 });
  });

  it('180 min + two halts = ₹2,180 excluding pickup', () => {
    expect(calculateFinalFare({ ...base, ride_seconds: 180 * 60, halt_amounts_paise: [100000, 100000] }, rates).payable_paise).toBe(218000);
  });

  it('halt charging off: halts pause the timer but add nothing', () => {
    const f = calculateFinalFare({ ...base, ride_seconds: 3600, halt_amounts_paise: [50000] }, { ...rates, day_halt_enabled: false });
    expect(f.day_halt_fare_paise).toBe(0);
  });

  it('tax on the subtotal, discount capped at the total, tip on top', () => {
    const f = calculateFinalFare({ ...base, ride_seconds: 3600, tax_percentages: [5], discount_paise: 1000, tip_paise: 2000 }, rates);
    expect(f).toMatchObject({ subtotal_paise: 6000, tax_paise: 300, total_fare_paise: 6300, discount_paise: 1000, tip_paise: 2000, payable_paise: 7300 });
    expect(calculateFinalFare({ ...base, ride_seconds: 60, discount_paise: 99999 }, rates).payable_paise).toBe(0);
  });

  it('active seconds exclude day-halt time, including an open halt', () => {
    const t0 = new Date('2026-12-23T08:00:00Z');
    const at = (m: number) => new Date(t0.getTime() + m * 60000);
    const halts = [
      { started_at: at(120), resumed_at: at(120 + 14 * 60) }, // 14 h overnight halt
      { started_at: at(14 * 60 + 180), resumed_at: null }, // still open
    ];
    // 120 min before the first halt + 60 min between halts; open halt excluded up to "now"
    expect(activeSeconds(t0, at(14 * 60 + 240), halts)).toBe((120 + 60) * 60);
  });

  it('rejects negative or fractional durations', () => {
    expect(() => rideFarePaise(-1, 6000)).toThrow();
    expect(() => rideFarePaise(1.5, 6000)).toThrow();
  });
});
