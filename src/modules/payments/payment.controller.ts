import { Request, Response } from 'express';
import { TripFareRepository } from '../trip-pricing/tripFare.repository';
import { PaymentService } from '../payments/payment.service';
import { logger } from '../../shared/logger';

/**
 * Time-based trips: the amount charged is the trip's server-calculated fare, never the amount the
 * app sends (which is kept only for logging). Legacy trips and requests without a trip keep using the
 * app amount, as before.
 */
async function serverAmountFor(tripId: unknown, appAmount: number): Promise<number> {
  if (!tripId || typeof tripId !== 'string') return appAmount;
  const trip = await TripFareRepository.findTrip(tripId).catch(() => null);
  if (!trip || trip.pricing_model !== 'time_based') return appAmount;
  const server = Number(trip.total_fare ?? 0);
  if (Math.abs(server - appAmount) >= 0.01) {
    logger.warn(`⚠️ Payment amount ₹${appAmount} from app differs from trip ${tripId} fare ₹${server}; charging server fare`);
  }
  return server;
}

export const PaymentController = {
  async createOrder(req: Request, res: Response): Promise<Response> {
    const { amount, driver_id, plan_id, billing_cycle } = req.body;

    if (!amount || isNaN(amount)) {
      return res.status(400).json({ message: 'Valid amount is required.' });
    }

    if (!driver_id || !plan_id || !billing_cycle) {
      return res
        .status(400)
        .json({ message: 'driver_id, plan_id, and billing_cycle are required.' });
    }

    try {
      const order = await PaymentService.createRazorpayOrder(
        driver_id,
        plan_id,
        billing_cycle,
        amount
      );
      return res.status(200).json({
        success: true,
        order_id: order.id,
        amount: order.amount,
        currency: order.currency,
      });
    } catch (error) {
      logger.error(`Controller Error (createOrder): ${error}`);
      return res.status(500).json({ message: 'Failed to create Razorpay order.' });
    }
  },

  async verifyPayment(req: Request, res: Response): Promise<Response> {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ message: 'Missing payment verification credentials.' });
    }

    try {
      const isValid = await PaymentService.verifySignature(req.body);

      if (isValid) {
        return res.status(200).json({ success: true, message: 'Payment verified successfully.' });
      } else {
        return res.status(400).json({ success: false, message: 'Invalid payment signature.' });
      }
    } catch (error) {
      logger.error(`Controller Error (verifyPayment): ${error}`);
      return res.status(500).json({ message: 'Internal server error during verification.' });
    }
  },

  async createRideOrder(req: Request, res: Response): Promise<Response> {
    const { trip_id } = req.body;
    const amount = await serverAmountFor(trip_id, Number(req.body.amount));

    if (!amount || isNaN(amount)) {
      return res.status(400).json({ message: 'Valid amount is required.' });
    }

    try {
      const order = await PaymentService.createRazorpayRideOrder(amount);
      return res.status(200).json({
        success: true,
        order_id: order.id,
        amount: order.amount,
        currency: order.currency,
      });
    } catch (error) {
      return res.status(500).json({ message: 'Failed to create Razorpay order.' });
    }
  },

  async createUPIOrder(req: Request, res: Response): Promise<Response> {
    const { trip_id, user_id, app } = req.body;
    const amount = await serverAmountFor(trip_id, Number(req.body.amount));

    if (!amount || isNaN(Number(amount)) || Number(amount) <= 0) {
      return res.status(400).json({ success: false, message: 'Valid amount is required.' });
    }

    try {
      const order = await PaymentService.createUPIOrder({
        amount: Number(amount),
        trip_id,
        user_id,
        app,
      });
      return res.status(200).json(order);
    } catch (error: any) {
      logger.error(`Controller Error (createUPIOrder): ${error}`);
      return res.status(500).json({ success: false, message: 'Failed to create UPI payment order.' });
    }
  },

  async verifyUPIOrderStatus(req: Request, res: Response): Promise<Response> {
    const { order_id, trip_id, mock_simulate, amount } = req.body;

    if (!order_id) {
      return res.status(400).json({ success: false, message: 'order_id is required.' });
    }

    try {
      const result = await PaymentService.verifyUPIOrderStatus({
        order_id,
        trip_id,
        mock_simulate,
        amount: amount ? Number(amount) : undefined,
      });
      return res.status(200).json(result);
    } catch (error: any) {
      logger.error(`Controller Error (verifyUPIOrderStatus): ${error}`);
      return res.status(500).json({ success: false, message: 'Failed to verify payment status.' });
    }
  },
};
