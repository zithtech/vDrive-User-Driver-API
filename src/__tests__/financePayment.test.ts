declare const jest: any;

const mockQuery = jest.fn();
const mockOutstanding = jest.fn();
const mockConfig = jest.fn();

jest.mock('../shared/database', () => ({
  query: (...a: any[]) => mockQuery(...a),
  getClient: async () => ({ query: jest.fn(), release: jest.fn() }),
}));
jest.mock('../modules/finance/finance-config.service', () => ({
  FinanceConfigService: { getConfig: () => mockConfig() },
}));

import { FinancePaymentService } from '../modules/finance/finance-payment.service';

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e: any) {
    return e.code;
  }
};

describe('FinancePaymentService.payFromWallet', () => {
  it('requires an 8-64 character idempotency key', async () => {
    for (const key of ['', 'short', 'x'.repeat(65)]) {
      expect(
        await codeOf(
          FinancePaymentService.payFromWallet(
            { id: 'u1', partyType: 'CUSTOMER' },
            { idempotencyKey: key }
          )
        )
      ).toBe('IDEMPOTENCY_KEY_REQUIRED');
    }
  });
});

describe('Eligibility: penalties are paid from the wallet, top up first if short', () => {
  // eligibility.service reads penalties through query(); mock it per call.
  const { EligibilityService } = require('../modules/finance/eligibility.service');
  const penaltyRows = (owed: number[]) => ({
    rows: owed.map((o, i) => ({
      id: `p${i}`,
      trip_id: 't',
      trip_code: 'T',
      reason: 'r',
      amount_paise: o,
      outstanding_paise: o,
      status: 'APPROVED',
    })),
  });
  const wallet = (rupees: number) => ({ rows: [{ balance: String(rupees) }] });

  beforeEach(() => {
    mockQuery.mockReset();
    mockOutstanding.mockReset();
    mockConfig.mockResolvedValue({
      enforcement_mode: 'ENFORCE',
      driver_min_balance_enabled: true,
      driver_min_wallet_balance_paise: 20000,
    });
  });

  it('customer owes ₹70 with ₹30 in the wallet: top up ₹40, ₹30 payable now', async () => {
    mockQuery.mockResolvedValueOnce(penaltyRows([7000])).mockResolvedValueOnce(wallet(30));
    const e = await EligibilityService.customerBooking('u1');
    expect(e.eligible).toBe(false);
    expect([e.wallet_balance_paise, e.payable_from_wallet_paise, e.required_topup_paise]).toEqual([
      3000, 3000, 4000,
    ]);
  });

  it('customer with enough in the wallet needs no top-up', async () => {
    mockQuery.mockResolvedValueOnce(penaltyRows([7000])).mockResolvedValueOnce(wallet(100));
    const e = await EligibilityService.customerBooking('u1');
    expect([e.payable_from_wallet_paise, e.required_topup_paise]).toEqual([7000, 0]);
  });

  it('driver ₹0 wallet, owes ₹30, ₹200 minimum: top up ₹230, then pay ₹30 from it', async () => {
    mockQuery.mockResolvedValueOnce(penaltyRows([3000])).mockResolvedValueOnce(wallet(0));
    const e = await EligibilityService.driverRides('d1');
    expect(e.reasons).toEqual(['OUTSTANDING_PENALTY', 'BELOW_MINIMUM_BALANCE']);
    expect(e.required_topup_paise).toBe(23000);
    expect(e.payable_from_wallet_paise).toBe(0);
  });

  it('driver ₹300 wallet, owes ₹30: no top-up, just pay from wallet', async () => {
    mockQuery.mockResolvedValueOnce(penaltyRows([3000])).mockResolvedValueOnce(wallet(300));
    const e = await EligibilityService.driverRides('d1');
    expect(e.reasons).toEqual(['OUTSTANDING_PENALTY']);
    expect([e.required_topup_paise, e.payable_from_wallet_paise]).toEqual([0, 3000]);
  });

  it('driver ₹120 wallet, nothing owed: top up ₹80 to reach the minimum', async () => {
    mockQuery.mockResolvedValueOnce(penaltyRows([])).mockResolvedValueOnce(wallet(120));
    const e = await EligibilityService.driverRides('d1');
    expect(e.reasons).toEqual(['BELOW_MINIMUM_BALANCE']);
    expect(e.required_topup_paise).toBe(8000);
  });
});

describe('RefundService.create input checks (wallet-only refunds)', () => {
  const { RefundService } = require('../modules/finance/refund.service');
  const base = {
    partyType: 'CUSTOMER',
    partyId: 'u1',
    refundPaise: 5000,
    reason: 'Overcharged for waiting',
    adminId: null,
    idempotencyKey: 'admin-key-1',
  };
  it('needs a reason of at least 5 characters', async () => {
    expect(await codeOf(RefundService.create({ ...base, reason: 'no' }))).toBe('REASON_REQUIRED');
  });
  it('needs a whole, positive amount up to ₹1,00,000', async () => {
    for (const refundPaise of [0, -1, 10.5, 10000001]) {
      expect(await codeOf(RefundService.create({ ...base, refundPaise }))).toBe('INVALID_AMOUNT');
    }
  });
  it('needs an idempotency key', async () => {
    expect(await codeOf(RefundService.create({ ...base, idempotencyKey: 'x' }))).toBe(
      'IDEMPOTENCY_KEY_REQUIRED'
    );
  });
});
