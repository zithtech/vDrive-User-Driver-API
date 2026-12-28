// src/modules/main-wallet-admin/mainWalletAdmin.routes.ts
import { NextFunction, Request, Response, Router } from 'express';
import { Joi, celebrate, Segments } from 'celebrate';
import isServiceAuthenticated from '../../shared/serviceAuthentication';
import { successResponse } from '../../shared/errorHandler';
import { MAIN_WALLET_REASONS, MainWalletAdminService, mainWalletLimits } from './mainWalletAdmin.service';

/** Mounted at /api/admin/main-wallet. Internal service key only (called by the admin backend). */
export const mainWalletAdminRouter = Router();
mainWalletAdminRouter.use(isServiceAuthenticated);

const adjustValidator = celebrate({
  [Segments.BODY]: Joi.object().keys({
    driver_id: Joi.string().uuid().required(),
    adjustment_type: Joi.string().valid('CREDIT', 'DEBIT').required(),
    amount: Joi.number().positive().precision(2).required(),
    reason_code: Joi.string()
      .valid(...Object.keys(MAIN_WALLET_REASONS))
      .required(),
    note: Joi.string().trim().min(5).max(500).required(),
    idempotency_key: Joi.string().trim().min(8).max(128).required(),
  }),
});

mainWalletAdminRouter.get('/limits', (_req: Request, res: Response) =>
  successResponse(res, 200, 'Main wallet adjustment limits', { ...mainWalletLimits(), reasons: MAIN_WALLET_REASONS })
);

mainWalletAdminRouter.post('/adjust', adjustValidator, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await MainWalletAdminService.adjust({ ...req.body, admin_id: (req as any).adminId || null });
    return successResponse(
      res,
      200,
      result.already_processed ? 'Already processed' : req.body.adjustment_type === 'CREDIT' ? 'Money added' : 'Money deducted',
      result
    );
  } catch (err) {
    next(err);
  }
});
