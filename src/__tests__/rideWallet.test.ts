import crypto from 'crypto';

declare const jest: any;

const mockRazorpayOrdersCreate = jest.fn();
const mockRazorpayOrdersFetchPayments = jest.fn();
const mockRazorpayPaymentsFetch = jest.fn();
const mockRazorpayPaymentsCapture = jest.fn();

jest.mock('razorpay', () => {
  return jest.fn().mockImplementation(() => ({
    orders: {
      create: mockRazorpayOrdersCreate,
      fetchPayments: mockRazorpayOrdersFetchPayments,
    },
    payments: {
      fetch: mockRazorpayPaymentsFetch,
      capture: mockRazorpayPaymentsCapture,
    },
  }));
});

jest.mock('../shared/database', () => ({
  query: jest.fn(),
  getClient: jest.fn(),
}));

jest.mock('../sockets/socket', () => ({
  emitToRoom: jest.fn(),
}));

jest.mock('../modules/notifications', () => ({
  DriverNotifications: {
    rideWalletTransaction: jest.fn().mockResolvedValue(undefined),
    lowRideWalletBalance: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../modules/notifications/notification.service', () => ({
  NotificationService: {
    sendNotificationToDriver: jest.fn().mockResolvedValue(undefined),
  },
}));

import { query } from '../shared/database';
import { RideWalletRepository } from '../modules/ride-wallet/ride-wallet.repository';
import { RideWalletService } from '../modules/ride-wallet/ride-wallet.service';
import { PromoService } from '../modules/promos/promo.service';
import { DriverReferralService } from '../modules/driver-referrals/driver-referral.service';
import {
  DEFAULT_RIDE_WALLET_CONFIG,
  fromPaise,
  roundCurrency,
  toPaise,
} from '../modules/ride-wallet/ride-wallet.model';
import { SubscriptionController } from '../modules/subscriptions/subscription.controller';

const mockQuery = query as any;

describe('Ride Wallet Business Logic & Security', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
    process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_123';
  });

  describe('Fixed-precision currency helpers', () => {
    it('avoids floating-point drift on decimal arithmetic', () => {
      expect(fromPaise(toPaise(0.1) + toPaise(0.2))).toBe(0.3);
      expect(roundCurrency(199.995)).toBe(200);
      expect(toPaise(1000)).toBe(100000);
    });
  });

  describe('calculateApplicableRideCharge', () => {
    it('calculates 10% ride deduction in PERCENTAGE mode', () => {
      const charge = RideWalletService.calculateApplicableRideCharge(
        { total_fare: 500, platform_fee: 1 },
        { ...DEFAULT_RIDE_WALLET_CONFIG, deduction_mode: 'PERCENTAGE', commission_percentage: 10 }
      );
      expect(charge).toBe(50);
    });

    it('uses flat charge in FLAT mode and clamps by max_ride_charge', () => {
      const charge = RideWalletService.calculateApplicableRideCharge(
        { total_fare: 2000 },
        { ...DEFAULT_RIDE_WALLET_CONFIG, deduction_mode: 'FLAT', flat_ride_charge: 120, max_ride_charge: 100 }
      );
      expect(charge).toBe(100);
    });

    it('uses trip platform_fee in PLATFORM_FEE mode', () => {
      const charge = RideWalletService.calculateApplicableRideCharge(
        { total_fare: 500, platform_fee: 45 },
        { ...DEFAULT_RIDE_WALLET_CONFIG, deduction_mode: 'PLATFORM_FEE' }
      );
      expect(charge).toBe(45);
    });
  });

  describe('createRechargeOrder', () => {
    it('derives 10x ride value from backend plan and creates Razorpay order', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'drv-1', status: 'active' }] } as any);
      jest.spyOn(RideWalletRepository, 'getRechargePlanById').mockResolvedValueOnce({
        id: 2,
        plan_name: '₹100 Recharge',
        recharge_amount: 100,
        ride_value: 1000,
        conversion_multiplier: 10,
        is_active: true,
        display_order: 2,
      });
      jest.spyOn(RideWalletRepository, 'findPaymentByIdempotencyKey').mockResolvedValueOnce(null);
      mockRazorpayOrdersCreate.mockResolvedValueOnce({
        id: 'order_rwl_100',
        amount: 10000,
        currency: 'INR',
      });
      const createPaySpy = jest
        .spyOn(RideWalletRepository, 'createRechargePayment')
        .mockResolvedValueOnce({
          id: 'pay-uuid-1',
          driver_id: 'drv-1',
          recharge_plan_id: 2,
          actual_payment_amount: 100,
          ride_value: 1000,
          conversion_multiplier: 10,
          currency: 'INR',
          payment_gateway: 'RAZORPAY',
          gateway_order_id: 'order_rwl_100',
          gateway_payment_id: null,
          gateway_signature: null,
          gateway_signature_verified: false,
          payment_status: 'CREATED',
          wallet_credit_status: 'PENDING',
          idempotency_key: 'idem_1',
          failure_reason: null,
          credited_at: null,
        });

      const res = await RideWalletService.createRechargeOrder('drv-1', {
        plan_id: 2,
        idempotency_key: 'idem_1',
      });

      expect(mockRazorpayOrdersCreate).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 10000, currency: 'INR', payment_capture: true })
      );
      expect(createPaySpy).toHaveBeenCalledWith(
        expect.objectContaining({ actual_payment_amount: 100, ride_value: 1000 })
      );
      expect(res.order_id).toBe('order_rwl_100');
      expect(res.amount_paise).toBe(10000);
      expect(res.ride_value).toBe(1000);
    });

    it('reuses existing unpaid order for duplicate idempotency_key', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'drv-1', status: 'active' }] } as any);
      jest.spyOn(RideWalletRepository, 'getRechargePlanById').mockResolvedValueOnce({
        id: 2,
        plan_name: '₹100 Recharge',
        recharge_amount: 100,
        ride_value: 1000,
        conversion_multiplier: 10,
        is_active: true,
        display_order: 2,
      });
      jest.spyOn(RideWalletRepository, 'findPaymentByIdempotencyKey').mockResolvedValueOnce({
        id: 'pay-uuid-1',
        driver_id: 'drv-1',
        recharge_plan_id: 2,
        actual_payment_amount: 100,
        ride_value: 1000,
        conversion_multiplier: 10,
        currency: 'INR',
        payment_gateway: 'RAZORPAY',
        gateway_order_id: 'order_existing_1',
        gateway_payment_id: null,
        gateway_signature: null,
        gateway_signature_verified: false,
        payment_status: 'CREATED',
        wallet_credit_status: 'PENDING',
        idempotency_key: 'idem_1',
        failure_reason: null,
        credited_at: null,
      });

      const res = await RideWalletService.createRechargeOrder('drv-1', {
        plan_id: 2,
        idempotency_key: 'idem_1',
      });

      expect(mockRazorpayOrdersCreate).not.toHaveBeenCalled();
      expect(res.order_id).toBe('order_existing_1');
    });
  });

  describe('verifyRechargePayment & webhook reconciliation', () => {
    const basePendingPayment = {
      id: 'pay-uuid-2',
      driver_id: 'drv-1',
      recharge_plan_id: 2,
      actual_payment_amount: 100,
      ride_value: 1000,
      conversion_multiplier: 10,
      currency: 'INR',
      payment_gateway: 'RAZORPAY',
      gateway_order_id: 'order_rwl_200',
      gateway_payment_id: null,
      gateway_signature: null,
      gateway_signature_verified: false,
      payment_status: 'CREATED' as const,
      wallet_credit_status: 'PENDING' as const,
      idempotency_key: 'idem_2',
      failure_reason: null,
      credited_at: null,
    };

    it('rejects tampered Razorpay signatures before contacting gateway', async () => {
      jest.spyOn(RideWalletRepository, 'findPaymentByOrderId').mockResolvedValueOnce(basePendingPayment);
      jest.spyOn(RideWalletRepository, 'getConfig').mockResolvedValueOnce(DEFAULT_RIDE_WALLET_CONFIG);
      const updateSpy = jest
        .spyOn(RideWalletRepository, 'updateRechargePaymentStatus')
        .mockResolvedValueOnce(basePendingPayment);

      await expect(
        RideWalletService.verifyRechargePayment('drv-1', {
          razorpay_order_id: 'order_rwl_200',
          razorpay_payment_id: 'pay_rzp_1',
          razorpay_signature: 'invalid_sig_deadbeef',
        })
      ).rejects.toMatchObject({ statusCode: 400 });

      expect(updateSpy).toHaveBeenCalledWith(
        'order_rwl_200',
        expect.objectContaining({ payment_status: 'FAILED', gateway_signature_verified: false })
      );
      expect(mockRazorpayPaymentsFetch).not.toHaveBeenCalled();
    });

    it('credits 10x ride value once signature AND Razorpay captured status are verified', async () => {
      const orderId = 'order_rwl_200';
      const paymentId = 'pay_rzp_captured_1';
      const validSig = crypto
        .createHmac('sha256', 'rzp_test_secret_123')
        .update(`${orderId}|${paymentId}`)
        .digest('hex');

      jest.spyOn(RideWalletRepository, 'findPaymentByOrderId').mockResolvedValueOnce(basePendingPayment);
      jest.spyOn(RideWalletRepository, 'getConfig').mockResolvedValueOnce(DEFAULT_RIDE_WALLET_CONFIG);
      mockRazorpayPaymentsFetch.mockResolvedValueOnce({
        id: paymentId,
        order_id: orderId,
        amount: 10000,
        currency: 'INR',
        status: 'captured',
      });
      mockQuery.mockResolvedValueOnce({ rows: [{ fcm_token: null }] } as any);

      jest.spyOn(RideWalletRepository, 'creditWalletForRechargePayment').mockResolvedValueOnce({
        alreadyCredited: false,
        payment: { ...basePendingPayment, payment_status: 'PAID', wallet_credit_status: 'CREDITED' },
        wallet: {
          id: 'wal-1',
          driver_id: 'drv-1',
          available_balance: 1000,
          total_credited: 1000,
          total_deducted: 0,
          last_recharge_at: new Date().toISOString(),
        },
        transaction: {
          id: 'tx-1',
          driver_id: 'drv-1',
          wallet_id: 'wal-1',
          transaction_reference: 'RWL-CR-TEST',
          transaction_type: 'CREDIT',
          source: 'RECHARGE',
          amount: 1000,
          actual_payment_amount: 100,
          balance_before: 0,
          balance_after: 1000,
          payment_reference: paymentId,
          recharge_payment_id: 'pay-uuid-2',
          ride_id: null,
          status: 'COMPLETED',
          description: 'Recharged ₹100',
          idempotency_key: 'recharge_credit_pay-uuid-2',
          created_at: new Date().toISOString(),
        },
      });

      const res = await RideWalletService.verifyRechargePayment('drv-1', {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: validSig,
      });

      expect(res.payment_status).toBe('PAID');
      expect(res.wallet_credit_status).toBe('CREDITED');
      expect(res.actual_payment_amount).toBe(100);
      expect(res.ride_value).toBe(1000);
      expect(res.available_balance).toBe(1000);
      expect(res.transaction_reference).toBe('RWL-CR-TEST');
    });

    it('skips duplicate webhook events atomically', async () => {
      jest.spyOn(RideWalletRepository, 'findPaymentByOrderId').mockResolvedValueOnce(basePendingPayment);
      jest.spyOn(RideWalletRepository, 'recordWebhookEventIfNew').mockResolvedValueOnce(false);

      const creditSpy = jest.spyOn(RideWalletRepository, 'creditWalletForRechargePayment');
      const res = await RideWalletService.handleRazorpayWebhook('evt_dup_1', 'payment.captured', {
        payment: { entity: { id: 'pay_1', order_id: 'order_rwl_200', amount: 10000 } },
      });

      expect(res).toEqual({ handledByRideWallet: true, success: true, skipped: true });
      expect(creditSpy).not.toHaveBeenCalled();
    });
  });

  describe('deductForCompletedRide', () => {
    it('blocks wallet deduction if trip is not COMPLETED', async () => {
      for (const nonCompletedStatus of ['REQUESTED', 'ACCEPTED', 'ARRIVING', 'ARRIVED', 'STARTED']) {
        await expect(
          RideWalletService.deductForCompletedRide({
            ride_id: 'trip-1',
            driver_id: 'drv-1',
            tripRecord: {
              trip_id: 'trip-1',
              driver_id: 'drv-1',
              trip_status: nonCompletedStatus,
              total_fare: 500,
            },
          })
        ).rejects.toMatchObject({ statusCode: 400 });
      }
    });

    it('deducts ride charge only once on COMPLETED trip and caps without negative balance', async () => {
      jest.spyOn(RideWalletRepository, 'getConfig').mockResolvedValueOnce(DEFAULT_RIDE_WALLET_CONFIG);
      jest.spyOn(RideWalletRepository, 'deductWalletForCompletedRide').mockResolvedValueOnce({
        alreadyDeducted: false,
        deductedAmount: 50,
        requestedCharge: 50,
        shortfallAmount: 0,
        wallet: {
          id: 'wal-1',
          driver_id: 'drv-1',
          available_balance: 950,
          total_credited: 1000,
          total_deducted: 50,
          last_recharge_at: null,
        },
        transaction: {
          id: 'tx-2',
          driver_id: 'drv-1',
          wallet_id: 'wal-1',
          transaction_reference: 'RWL-DR-TEST',
          transaction_type: 'DEBIT',
          source: 'COMPLETED_RIDE',
          amount: 50,
          actual_payment_amount: null,
          balance_before: 1000,
          balance_after: 950,
          payment_reference: 'trip-1',
          recharge_payment_id: null,
          ride_id: 'trip-1',
          status: 'COMPLETED',
          description: 'Completed ride charge',
          idempotency_key: 'ride_deduction_trip-1',
          created_at: new Date().toISOString(),
        },
      });
      mockQuery.mockResolvedValueOnce({ rows: [{ fcm_token: null }] } as any);

      const res = await RideWalletService.deductForCompletedRide({
        ride_id: 'trip-1',
        driver_id: 'drv-1',
        tripRecord: {
          trip_id: 'trip-1',
          driver_id: 'drv-1',
          trip_status: 'COMPLETED',
          total_fare: 500,
        },
      });

      expect(res.deducted_amount).toBe(50);
      expect(res.available_balance).toBe(950);
      expect(res.already_deducted).toBe(false);
    });
  });

  describe('checkDriverEligibility & deprecated subscription routes', () => {
    it('flags insufficient balance without going negative', async () => {
      jest.spyOn(RideWalletRepository, 'getWalletSummary').mockResolvedValueOnce({
        available_balance: 0,
        total_credited: 1000,
        total_deducted: 1000,
        low_balance_threshold: 100,
        min_required_balance: 1,
        last_recharge_at: null,
      });

      const el = await RideWalletService.checkDriverEligibility('drv-1');
      expect(el.eligible).toBe(false);
      expect(el.is_low_balance).toBe(true);
      expect(el.reason).toContain('Insufficient ride wallet balance');
    });

    it('returns 410 Gone on discontinued subscription purchase endpoints', async () => {
      const mockRes: any = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };
      await SubscriptionController.createAutoSubscription({} as any, mockRes);
      expect(mockRes.status).toHaveBeenCalledWith(410);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, statusCode: 410 })
      );
    });
  });

  describe('Promo bonus & referral Ride Wallet rewards', () => {
    it('adds bonus ride value when promo_code is valid without discounting Razorpay cash amount', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'drv-1', status: 'active' }] } as any);
      jest.spyOn(RideWalletRepository, 'getRechargePlanById').mockResolvedValueOnce({
        id: 2,
        plan_name: '₹100 Recharge',
        recharge_amount: 100,
        ride_value: 1000,
        conversion_multiplier: 10,
        is_active: true,
        display_order: 2,
      });
      jest.spyOn(PromoService, 'validatePromo').mockResolvedValueOnce({
        isValid: true,
        promo: { id: 11, code: 'DRIVE100' } as any,
        discountAmount: 100,
        message: 'Promo applied successfully',
      });
      jest.spyOn(RideWalletRepository, 'findPaymentByIdempotencyKey').mockResolvedValueOnce(null);
      mockRazorpayOrdersCreate.mockResolvedValueOnce({
        id: 'order_promo_100',
        amount: 10000,
        currency: 'INR',
      });
      const createPaySpy = jest
        .spyOn(RideWalletRepository, 'createRechargePayment')
        .mockResolvedValueOnce({
          id: 'pay-promo-1',
          driver_id: 'drv-1',
          recharge_plan_id: 2,
          actual_payment_amount: 100,
          ride_value: 1000,
          bonus_ride_value: 100,
          promo_code: 'DRIVE100',
          applied_promo_id: 11,
          conversion_multiplier: 10,
          currency: 'INR',
          payment_gateway: 'RAZORPAY',
          gateway_order_id: 'order_promo_100',
          gateway_payment_id: null,
          gateway_signature: null,
          gateway_signature_verified: false,
          payment_status: 'CREATED',
          wallet_credit_status: 'PENDING',
          idempotency_key: 'idem_promo_1',
          failure_reason: null,
          credited_at: null,
        });

      const res = await RideWalletService.createRechargeOrder('drv-1', {
        plan_id: 2,
        idempotency_key: 'idem_promo_1',
        promo_code: 'drive100',
      });

      expect(mockRazorpayOrdersCreate).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 10000 })
      );
      expect(createPaySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          actual_payment_amount: 100,
          ride_value: 1000,
          bonus_ride_value: 100,
          promo_code: 'DRIVE100',
        })
      );
      expect(res.bonus_ride_value).toBe(100);
      expect(res.total_ride_value).toBe(1100);
    });

    it('credits referral rewards to driver_ride_wallets via creditReferralReward', async () => {
      const creditRefSpy = jest
        .spyOn(RideWalletRepository, 'creditReferralReward')
        .mockResolvedValueOnce({
          alreadyCredited: false,
          wallet: {
            id: 'wal-ref-1',
            driver_id: 'drv-ref-1',
            available_balance: 100,
            total_credited: 100,
            total_deducted: 0,
            last_recharge_at: null,
          },
          transaction: {
            id: 'tx-ref-1',
            driver_id: 'drv-ref-1',
            wallet_id: 'wal-ref-1',
            transaction_reference: 'RWL-RF-TEST',
            transaction_type: 'CREDIT',
            source: 'REFERRAL_REWARD',
            amount: 100,
            actual_payment_amount: null,
            balance_before: 0,
            balance_after: 100,
            payment_reference: 'ref-uuid-1',
            recharge_payment_id: null,
            ride_id: null,
            status: 'COMPLETED',
            description: 'Referral bonus',
            idempotency_key: 'referral_referee_ref-uuid-1',
            created_at: new Date().toISOString(),
          },
        });

      const ok = await DriverReferralService.issueWalletReward(
        'drv-ref-1',
        100,
        'REFEREE',
        'ref-uuid-1',
        'Welcome reward for joining via referral'
      );

      expect(ok).toBe(true);
      expect(creditRefSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          driverId: 'drv-ref-1',
          amount: 100,
          referralId: 'ref-uuid-1',
          rewardRole: 'REFEREE',
        })
      );
    });
  });
});
