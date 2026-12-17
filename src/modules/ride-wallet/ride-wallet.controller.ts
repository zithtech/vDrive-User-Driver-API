// src/modules/ride-wallet/ride-wallet.controller.ts
import { Request, Response, NextFunction } from 'express';
import { RideWalletService } from './ride-wallet.service';
import { RideWalletRepository } from './ride-wallet.repository';
import { successResponse } from '../../shared/errorHandler';
import { logger } from '../../shared/logger';

export const RideWalletController = {
  async getRechargePlans(_req: Request, res: Response, next: NextFunction) {
    try {
      const data = await RideWalletService.getRechargePlans();
      return successResponse(res, 200, 'Recharge plans fetched successfully', data);
    } catch (err: any) {
      logger.error(`Error in getRechargePlans: ${err.message}`);
      next(err);
    }
  },

  async createRechargeOrder(req: any, res: Response, next: NextFunction) {
    try {
      const driverId = req.user?.id;
      if (!driverId) throw { statusCode: 401, message: 'Unauthorized' };
      const result = await RideWalletService.createRechargeOrder(driverId, req.body);
      return successResponse(res, 201, 'Recharge order created successfully', result);
    } catch (err: any) {
      logger.error(`Error in createRechargeOrder: ${err.message}`);
      next(err);
    }
  },

  async verifyRechargePayment(req: any, res: Response, next: NextFunction) {
    try {
      const driverId = req.user?.id;
      if (!driverId) throw { statusCode: 401, message: 'Unauthorized' };
      const result = await RideWalletService.verifyRechargePayment(driverId, req.body);
      const message =
        result.wallet_credit_status === 'CREDITED'
          ? 'Recharge payment verified and ride value credited'
          : 'Payment verification pending gateway confirmation';
      return successResponse(res, 200, message, result);
    } catch (err: any) {
      logger.error(`Error in verifyRechargePayment: ${err.message}`);
      next(err);
    }
  },

  async getRechargeStatus(req: any, res: Response, next: NextFunction) {
    try {
      const driverId = req.user?.id;
      if (!driverId) throw { statusCode: 401, message: 'Unauthorized' };
      const { orderId } = req.params;
      const result = await RideWalletService.getRechargeStatus(driverId, orderId);
      return successResponse(res, 200, 'Recharge status fetched successfully', result);
    } catch (err: any) {
      logger.error(`Error in getRechargeStatus: ${err.message}`);
      next(err);
    }
  },

  async getBalance(req: any, res: Response, next: NextFunction) {
    try {
      const driverId = req.user?.id;
      if (!driverId) throw { statusCode: 401, message: 'Unauthorized' };
      const result = await RideWalletService.getBalance(driverId);
      return successResponse(res, 200, 'Ride wallet balance fetched successfully', result);
    } catch (err: any) {
      logger.error(`Error in getBalance: ${err.message}`);
      next(err);
    }
  },

  async getSummary(req: any, res: Response, next: NextFunction) {
    try {
      const driverId = req.user?.id;
      if (!driverId) throw { statusCode: 401, message: 'Unauthorized' };
      const result = await RideWalletService.getSummary(driverId);
      return successResponse(res, 200, 'Ride wallet summary fetched successfully', result);
    } catch (err: any) {
      logger.error(`Error in getSummary: ${err.message}`);
      next(err);
    }
  },

  async getTransactions(req: any, res: Response, next: NextFunction) {
    try {
      const driverId = req.user?.id;
      if (!driverId) throw { statusCode: 401, message: 'Unauthorized' };
      const { limit, offset, type, source } = req.query;
      const result = await RideWalletService.getTransactions(driverId, {
        limit: limit ? Number(limit) : 20,
        offset: offset ? Number(offset) : 0,
        type: type ? String(type) : 'ALL',
        source: source ? String(source) : 'ALL',
      });
      return successResponse(res, 200, 'Ride wallet transactions fetched successfully', result);
    } catch (err: any) {
      logger.error(`Error in getTransactions: ${err.message}`);
      next(err);
    }
  },

  async deductForCompletedRide(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await RideWalletService.deductForCompletedRide(req.body);
      return successResponse(res, 200, 'Ride deduction processed successfully', result);
    } catch (err: any) {
      logger.error(`Error in deductForCompletedRide: ${err.message}`);
      next(err);
    }
  },

  // Admin / service-to-service endpoints
  async adminGetDriverWallet(req: Request, res: Response, next: NextFunction) {
    try {
      const driverId = String(req.params.driverId);
      const [summary, txData] = await Promise.all([
        RideWalletService.getSummary(driverId),
        RideWalletService.getTransactions(driverId, {
          limit: Number(req.query.limit) || 50,
          offset: Number(req.query.offset) || 0,
        }),
      ]);
      return successResponse(res, 200, 'Driver ride wallet fetched successfully', {
        summary,
        ...txData,
      });
    } catch (err: any) {
      next(err);
    }
  },

  async adminAdjustBalance(req: any, res: Response, next: NextFunction) {
    try {
      const adminId = req.adminId || req.user?.id;
      const result = await RideWalletService.adminAdjustBalance({
        ...req.body,
        admin_id: adminId,
      });
      return successResponse(res, 200, 'Ride wallet adjusted successfully', result);
    } catch (err: any) {
      next(err);
    }
  },

  async adminListAllPlans(_req: Request, res: Response, next: NextFunction) {
    try {
      const plans = await RideWalletRepository.getRechargePlans(true);
      return successResponse(res, 200, 'All ride recharge plans fetched', { plans });
    } catch (err: any) {
      next(err);
    }
  },

  async adminCreatePlan(req: Request, res: Response, next: NextFunction) {
    try {
      const plan = await RideWalletRepository.createRechargePlan(req.body);
      return successResponse(res, 201, 'Ride recharge plan created', { plan });
    } catch (err: any) {
      next(err);
    }
  },

  async adminUpdatePlan(req: Request, res: Response, next: NextFunction) {
    try {
      const id = Number(req.params.id);
      const plan = await RideWalletRepository.updateRechargePlan(id, req.body);
      if (!plan) throw { statusCode: 404, message: 'Recharge plan not found' };
      return successResponse(res, 200, 'Ride recharge plan updated', { plan });
    } catch (err: any) {
      next(err);
    }
  },

  async adminGetConfig(_req: Request, res: Response, next: NextFunction) {
    try {
      const config = await RideWalletRepository.getConfig();
      return successResponse(res, 200, 'Ride wallet config fetched', { config });
    } catch (err: any) {
      next(err);
    }
  },

  async adminUpdateConfig(req: Request, res: Response, next: NextFunction) {
    try {
      const config = await RideWalletRepository.updateConfig(req.body);
      return successResponse(res, 200, 'Ride wallet config updated', { config });
    } catch (err: any) {
      next(err);
    }
  },
};
