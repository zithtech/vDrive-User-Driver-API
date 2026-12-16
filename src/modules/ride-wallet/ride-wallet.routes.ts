// src/modules/ride-wallet/ride-wallet.routes.ts
import { Router } from 'express';
import isAuthenticated from '../../shared/authentication';
import isServiceAuthenticated from '../../shared/serviceAuthentication';
import { RideWalletController } from './ride-wallet.controller';
import {
  adminAdjustWalletValidator,
  adminRechargePlanValidator,
  adminUpdateConfigValidator,
  createRechargeOrderValidator,
  rechargeStatusParamsValidator,
  rideDeductionValidator,
  transactionsQueryValidator,
  verifyRechargeValidator,
} from './ride-wallet.validator';

export const rideWalletRouter = Router();

// Driver Ride Wallet endpoints (authenticated driver JWT)
rideWalletRouter.post(
  '/recharge/create-order',
  isAuthenticated,
  createRechargeOrderValidator,
  RideWalletController.createRechargeOrder
);
rideWalletRouter.post(
  '/recharge/verify',
  isAuthenticated,
  verifyRechargeValidator,
  RideWalletController.verifyRechargePayment
);
rideWalletRouter.get(
  '/recharge/status/:orderId',
  isAuthenticated,
  rechargeStatusParamsValidator,
  RideWalletController.getRechargeStatus
);
rideWalletRouter.get('/balance', isAuthenticated, RideWalletController.getBalance);
rideWalletRouter.get('/summary', isAuthenticated, RideWalletController.getSummary);
rideWalletRouter.get(
  '/transactions',
  isAuthenticated,
  transactionsQueryValidator,
  RideWalletController.getTransactions
);

// Internal completed-ride settlement endpoint (service-to-service only)
rideWalletRouter.post(
  '/ride-deduction',
  isServiceAuthenticated,
  rideDeductionValidator,
  RideWalletController.deductForCompletedRide
);

export const rideWalletAdminRouter = Router();
rideWalletAdminRouter.use(isServiceAuthenticated);
rideWalletAdminRouter.get('/driver/:driverId', RideWalletController.adminGetDriverWallet);
rideWalletAdminRouter.post(
  '/adjust',
  adminAdjustWalletValidator,
  RideWalletController.adminAdjustBalance
);
rideWalletAdminRouter.get('/plans', RideWalletController.adminListAllPlans);
rideWalletAdminRouter.post('/plans', adminRechargePlanValidator, RideWalletController.adminCreatePlan);
rideWalletAdminRouter.put('/plans/:id', RideWalletController.adminUpdatePlan);
rideWalletAdminRouter.get('/config', RideWalletController.adminGetConfig);
rideWalletAdminRouter.put('/config', adminUpdateConfigValidator, RideWalletController.adminUpdateConfig);
