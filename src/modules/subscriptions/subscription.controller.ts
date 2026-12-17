import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { SubscriptionService } from './subscription.service';
import { SubscriptionRepository } from './subscription.repository';
import { successResponse, errorResponse } from '../../shared/errorHandler';
import { logger } from '../../shared/logger';

const SUBSCRIPTIONS_REMOVED_MSG =
  'Subscription plans and auto-renewals have been discontinued. Please use the 10x Ride Wallet recharge endpoints.';

export const SubscriptionController = {
  // Discontinued Subscription Purchase / Auto-Renew Endpoints (410 Gone)
  async createOrder(_req: any, res: Response) {
    return errorResponse(res, 410, SUBSCRIPTIONS_REMOVED_MSG, { code: 'SUBSCRIPTIONS_DISCONTINUED' });
  },

  async verifyPayment(_req: any, res: Response) {
    return errorResponse(res, 410, SUBSCRIPTIONS_REMOVED_MSG, { code: 'SUBSCRIPTIONS_DISCONTINUED' });
  },

  async createAutoSubscription(_req: any, res: Response) {
    return errorResponse(res, 410, SUBSCRIPTIONS_REMOVED_MSG, { code: 'SUBSCRIPTIONS_DISCONTINUED' });
  },

  async verifySubscriptionPayment(_req: any, res: Response) {
    return errorResponse(res, 410, SUBSCRIPTIONS_REMOVED_MSG, { code: 'SUBSCRIPTIONS_DISCONTINUED' });
  },

  async previewPlanChange(_req: any, res: Response) {
    return errorResponse(res, 410, SUBSCRIPTIONS_REMOVED_MSG, { code: 'SUBSCRIPTIONS_DISCONTINUED' });
  },

  async toggleAutoRenew(_req: any, res: Response) {
    return errorResponse(res, 410, SUBSCRIPTIONS_REMOVED_MSG, { code: 'SUBSCRIPTIONS_DISCONTINUED' });
  },

  async buyWithWallet(_req: any, res: Response) {
    return errorResponse(res, 410, SUBSCRIPTIONS_REMOVED_MSG, { code: 'SUBSCRIPTIONS_DISCONTINUED' });
  },

  // ─── Existing: Queries ──────────────────────────────────────────────
  async getMySubscription(req: any, res: Response, next: NextFunction) {
    try {
      const driverId = req.user.id;
      const subscription = await SubscriptionService.getMySubscription(driverId);
      return successResponse(res, 200, 'My subscription fetched successfully', subscription);
    } catch (error: any) {
      next(error);
    }
  },

  async getAllPlans(_req: Request, res: Response) {
    return errorResponse(res, 410, SUBSCRIPTIONS_REMOVED_MSG, { code: 'SUBSCRIPTIONS_DISCONTINUED' });
  },

  async getAllActiveSubscriptions(req: Request, res: Response, next: NextFunction) {
    try {
      const subscriptions = await SubscriptionService.getAllActiveSubscriptions();
      return successResponse(
        res,
        200,
        'Historical active subscriptions fetched successfully',
        subscriptions
      );
    } catch (error: any) {
      next(error);
    }
  },

  async getSubscriptionHistory(req: any, res: Response, next: NextFunction) {
    try {
      const driverId = req.user.id;
      const history = await SubscriptionService.getSubscriptionHistory(driverId);
      return successResponse(res, 200, 'Historical subscription records fetched successfully', history);
    } catch (error: any) {
      logger.error(`Error in getSubscriptionHistory: ${error.message}`);
      next(error);
    }
  },

  // Deprecated subscription webhook handler (legacy records no longer auto-renew)
  async handleRazorpayWebhook(req: Request, res: Response) {
    try {
      const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
      if (webhookSecret) {
        const receivedSignature = req.headers['x-razorpay-signature'] as string;
        const rawPayload = (req as any).rawBody
          ? (req as any).rawBody
          : Buffer.from(JSON.stringify(req.body || {}));
        const expectedSignature = crypto
          .createHmac('sha256', webhookSecret)
          .update(rawPayload)
          .digest('hex');

        const bufA = Buffer.from(String(receivedSignature || ''), 'utf8');
        const bufB = Buffer.from(expectedSignature, 'utf8');
        if (bufA.length === 0 || bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
          logger.warn('Razorpay webhook signature verification failed');
          return res.status(400).json({ error: 'Invalid signature' });
        }
      }

      const { event } = req.body;
      const eventId = (req.headers['x-razorpay-event-id'] as string) || `evt_${Date.now()}`;
      logger.info(`Ignored legacy subscription webhook: ${event} (${eventId})`);
      return res.status(200).json({ success: true, ignored: true });
    } catch (error: any) {
      logger.error(`Razorpay webhook processing error: ${error.message}`);
      return res.status(200).json({ success: false, error: error.message });
    }
  },
};
