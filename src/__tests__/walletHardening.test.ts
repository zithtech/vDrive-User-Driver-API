import crypto from 'crypto';

declare const jest: any;

const mockOrdersCreate = jest.fn();
const mockOrdersFetch = jest.fn();
const mockPaymentsFetch = jest.fn();
const mockPaymentsCapture = jest.fn();

jest.mock('razorpay', () =>
  jest.fn().mockImplementation(() => ({
    orders: { create: mockOrdersCreate, fetch: mockOrdersFetch },
    payments: { fetch: mockPaymentsFetch, capture: mockPaymentsCapture },
  }))
);

import { requireSelf } from '../shared/requireSelf';
import { createTopupOrder, verifyTopupPayment, isDuplicateCredit } from '../shared/razorpayTopup';

const SECRET = 'test_secret';
const sign = (orderId: string, paymentId: string) =>
  crypto.createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex');

const mockRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe('requireSelf', () => {
  const run = (user: any, params: any, role?: 'customer' | 'driver') => {
    const req: any = { user, params };
    const res = mockRes();
    const next = jest.fn();
    requireSelf('id', role)(req, res, next);
    return { res, next };
  };

  it('lets a customer reach their own wallet', () => {
    const { next } = run({ id: 'u1', role: 'customer' }, { id: 'u1' }, 'customer');
    expect(next).toHaveBeenCalled();
  });

  it("refuses another customer's wallet", () => {
    const { res, next } = run({ id: 'u1', role: 'customer' }, { id: 'u2' }, 'customer');
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('refuses a customer token on a driver wallet with the same id', () => {
    const { res, next } = run({ id: 'x1', role: 'customer' }, { id: 'x1' }, 'driver');
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('refuses a request with no app user (service API key)', () => {
    const { res, next } = run(undefined, { id: 'u1' }, 'customer');
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });
});

describe('verifyTopupPayment', () => {
  const base = {
    ownerId: 'user-1',
    purpose: 'CUSTOMER_WALLET_TOPUP' as const,
    orderId: 'order_1',
    paymentId: 'pay_1',
    signature: '',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.RAZORPAY_KEY_ID = 'key';
    process.env.RAZORPAY_KEY_SECRET = SECRET;
    base.signature = sign(base.orderId, base.paymentId);
    mockOrdersFetch.mockResolvedValue({
      id: 'order_1',
      amount: 10000,
      notes: { owner_id: 'user-1', purpose: 'CUSTOMER_WALLET_TOPUP' },
    });
    mockPaymentsFetch.mockResolvedValue({
      id: 'pay_1',
      order_id: 'order_1',
      amount: 10000,
      currency: 'INR',
      status: 'captured',
    });
  });

  it('credits the amount Razorpay captured, not a client-supplied one', async () => {
    const r = await verifyTopupPayment(base);
    expect(r).toMatchObject({ status: 'CAPTURED', amountPaise: 10000, amountRupees: 100 });
  });

  it('rejects a bad signature without calling Razorpay', async () => {
    await expect(verifyTopupPayment({ ...base, signature: 'bad' })).rejects.toMatchObject({ statusCode: 400 });
    expect(mockOrdersFetch).not.toHaveBeenCalled();
  });

  it("rejects someone else's order", async () => {
    await expect(verifyTopupPayment({ ...base, ownerId: 'user-2' })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('rejects an order made for another purpose', async () => {
    await expect(
      verifyTopupPayment({ ...base, purpose: 'DRIVER_WALLET_TOPUP' })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('rejects a payment from a different order', async () => {
    mockPaymentsFetch.mockResolvedValue({ order_id: 'order_9', amount: 10000, currency: 'INR', status: 'captured' });
    await expect(verifyTopupPayment(base)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('rejects a payment whose amount differs from the order', async () => {
    mockPaymentsFetch.mockResolvedValue({ order_id: 'order_1', amount: 100, currency: 'INR', status: 'captured' });
    await expect(verifyTopupPayment(base)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('returns PENDING (no credit) while the payment is not captured', async () => {
    mockPaymentsFetch.mockResolvedValue({ order_id: 'order_1', amount: 10000, currency: 'INR', status: 'authorized' });
    mockPaymentsCapture.mockRejectedValue(new Error('gateway busy'));
    await expect(verifyTopupPayment(base)).resolves.toEqual({ status: 'PENDING' });
  });

  it('captures an authorized payment and then credits it', async () => {
    mockPaymentsFetch.mockResolvedValue({ order_id: 'order_1', amount: 10000, currency: 'INR', status: 'authorized' });
    mockPaymentsCapture.mockResolvedValue({ order_id: 'order_1', amount: 10000, currency: 'INR', status: 'captured' });
    await expect(verifyTopupPayment(base)).resolves.toMatchObject({ status: 'CAPTURED', amountRupees: 100 });
  });

  it('accepts a legacy order without notes', async () => {
    mockOrdersFetch.mockResolvedValue({ id: 'order_1', amount: 10000, notes: {} });
    await expect(verifyTopupPayment(base)).resolves.toMatchObject({ status: 'CAPTURED' });
  });
});

describe('createTopupOrder', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.RAZORPAY_KEY_ID = 'key';
    process.env.RAZORPAY_KEY_SECRET = SECRET;
    mockOrdersCreate.mockResolvedValue({ id: 'order_1' });
  });

  it('tags the order with its owner and purpose', async () => {
    await createTopupOrder({ ownerId: 'driver-1', purpose: 'DRIVER_WALLET_TOPUP', amountRupees: 250, receiptPrefix: 'wallet' });
    expect(mockOrdersCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 25000,
        notes: { owner_id: 'driver-1', purpose: 'DRIVER_WALLET_TOPUP' },
      })
    );
  });

  it('rejects amounts below ₹1', async () => {
    await expect(
      createTopupOrder({ ownerId: 'd', purpose: 'DRIVER_WALLET_TOPUP', amountRupees: 0.5, receiptPrefix: 'w' })
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('isDuplicateCredit', () => {
  it('recognises a Postgres unique violation', () => {
    expect(isDuplicateCredit({ code: '23505' })).toBe(true);
    expect(isDuplicateCredit(new Error('other'))).toBe(false);
  });
});
