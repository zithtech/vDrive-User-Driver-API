import { Router } from 'express';
import crypto from 'crypto';
import userRoutes from '../modules/users/user.routes';
import driverRoutes from '../modules/drivers/driver.routes';
import authRoutes from '../modules/auth/auth.routes';
import s3Routes from '../modules/s3/s3.routes';
import { isAuthenticatedOrService } from '../shared/serviceAuthentication';
import emailRoutes from '../modules/email/email.routes';
import isAuthenticated from '../shared/authentication';
import tripRoutes from '../modules/trip/trip.routes';
import paymentRoutes from '../modules/payments/payment.routes';
import simulationRoutes from '../modules/simulation/simulation.routes';
import tripTransactionRoutes from '../modules/triptransactions/triptransaction.routes';
import pricingRoutes from '../modules/pricing/pricing.routes';
import subscriptionRoutes from '../modules/subscriptions/subscription.routes';
import { rideWalletRouter, rideWalletAdminRouter } from '../modules/ride-wallet/ride-wallet.routes';
import { RideWalletController } from '../modules/ride-wallet/ride-wallet.controller';
import { RideWalletService } from '../modules/ride-wallet/ride-wallet.service';
import driverDocumentsRoutes from '../modules/drivers/driver-documents.routes';
import tripVerificationRoutes from '../modules/drivers/trip-verification.routes';
import adminRoutes from '../modules/admin/admin.routes';
import promoRoutes from '../modules/promos/promo.routes';
import notificationRoutes from '../modules/notifications/notification.routes';
import notificationManagementRoutes from '../modules/notification-management/notification-management.routes';
import sosRoutes from '../modules/sos/sos.routes';
import referralRoutes from '../modules/referrals/referral.routes';
import couponRoutes from '../modules/coupon-management/coupon.routes';
import driverReferralRoutes from '../modules/driver-referrals/driver-referral.routes';
import supportRoutes from '../modules/support/support.routes';
import walletRoutes from '../modules/wallet/wallet.routes';
import kycRoutes from '../modules/kyc/kyc.routes';
import drivingTestRoutes from '../modules/driving-test/driving-test.routes';
import { logger } from '../shared/logger';
import { mainWalletAdminRouter } from '../modules/main-wallet-admin/mainWalletAdmin.routes';
import { financeAdminRouter, financeAppRouter } from '../modules/finance/finance.routes';

const router = Router();

router.get('/health-check', (req, res) => {
  logger.info('Health check called');
  res.status(200).json({ status: 'OK', message: 'Server is healthy' });
});

router.get('/media/proxy', async (req, res) => {
  try {
    const { url } = req.query;
    if (!url || typeof url !== 'string') return res.status(400).send('URL is required');

    if (url.includes('amazonaws.com')) {
      let key = url.split('.amazonaws.com/')[1];
      if (!key) return res.status(400).send('Invalid S3 URL');

      // Strip any query parameters
      key = key.split('?')[0];

      // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load (circular deps / mock order)
      const { s3Service } = require('../modules/s3/s3.service');
      const signedUrl = await s3Service.getReadUrl(decodeURIComponent(key));

      // Allow cross-origin loading for images to prevent browser blocking (CORP/CORS)
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      return res.redirect(signedUrl);
    }

    return res.status(400).send('Only S3 URLs are supported for proxying currently');
  } catch (error) {
    logger.error('Media proxy error:', error);
    res.status(500).send('Error proxying media');
  }
});

// ✅ PUBLIC ROUTES
router.use('/auth', authRoutes);
router.use('/referrals', referralRoutes);
router.use('/drivers/referral', driverReferralRoutes);

// Razorpay Webhook (Public — Razorpay verifies via signature, not auth token)
router.post('/webhooks/razorpay', async (req: any, res) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (webhookSecret) {
      const receivedSignature = String(req.headers['x-razorpay-signature'] || '');
      const rawPayload = req.rawBody ? req.rawBody : Buffer.from(JSON.stringify(req.body || {}));
      const expectedSignature = crypto
        .createHmac('sha256', webhookSecret)
        .update(rawPayload)
        .digest('hex');

      const bufA = Buffer.from(receivedSignature, 'utf8');
      const bufB = Buffer.from(expectedSignature, 'utf8');
      if (bufA.length === 0 || bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
        logger.warn('Razorpay webhook signature verification failed');
        return res.status(400).json({ error: 'Invalid signature' });
      }
    }

    const { event, payload } = req.body || {};
    const eventId = String(req.headers['x-razorpay-event-id'] || `evt_${Date.now()}`);
    logger.info(`Received Razorpay webhook: ${event} (${eventId})`);

    const rwResult = await RideWalletService.handleRazorpayWebhook(eventId, event, payload);
    if (rwResult.handledByRideWallet) {
      return res.status(200).json(rwResult);
    }

    // Legacy subscription webhooks are acknowledged cleanly without extending obsolete subscriptions
    logger.info(`Ignored non-ride-wallet Razorpay webhook event: ${event} (${eventId})`);
    return res.status(200).json({ success: true, ignored: true });
  } catch (error: any) {
    logger.error(`Razorpay webhook processing error: ${error?.message || error}`);
    return res.status(200).json({ success: false, error: error?.message || 'Webhook error' });
  }
});

router.use(isAuthenticatedOrService);
router.get('/recharge-plans', RideWalletController.getRechargePlans);
router.use('/wallet', rideWalletRouter);
router.use('/admin/ride-wallet', rideWalletAdminRouter);
router.use('/admin/main-wallet', mainWalletAdminRouter);
router.use('/admin/finance', financeAdminRouter);
router.use('/invoices', emailRoutes);
router.use('/subscriptions', subscriptionRoutes);
router.use('/admin', adminRoutes);
router.use('/promos', promoRoutes);
router.use('/notifications', notificationRoutes);
router.use('/notification-management', notificationManagementRoutes);
router.use('/sos', sosRoutes);
router.use('/support', supportRoutes);
router.use('/s3', s3Routes);
router.use('/generate-presigned-url', s3Routes);
router.use('/kyc/video', kycRoutes);
router.use('/driving-test', drivingTestRoutes);
router.use('/admin/driving-tests', drivingTestRoutes);

router.use(isAuthenticated);
router.use('/trips', tripRoutes);
router.use('/users', userRoutes);
router.use('/drivers', driverRoutes);
router.use('/payment', paymentRoutes);
router.use('/simulation', simulationRoutes);
router.use('/triptransactions', tripTransactionRoutes);
router.use('/pricing', pricingRoutes);
router.use('/drivers/documents', driverDocumentsRoutes);
router.use('/drivers/trip-verification', tripVerificationRoutes);
router.use('/coupons', couponRoutes);
router.use('/wallet', walletRoutes);
router.use('/finance', financeAppRouter);

export default router;
