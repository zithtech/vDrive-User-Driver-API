// src/modules/ride-wallet/ride-wallet.validator.ts
import { Joi, celebrate, Segments } from 'celebrate';

export const createRechargeOrderValidator = celebrate({
  [Segments.BODY]: Joi.object().keys({
    plan_id: Joi.number().integer().positive().required(),
    idempotency_key: Joi.string().trim().min(4).max(128).optional(),
    promo_code: Joi.string().trim().max(100).allow('', null).optional(),
  }),
});

export const verifyRechargeValidator = celebrate({
  [Segments.BODY]: Joi.object().keys({
    razorpay_order_id: Joi.string().trim().required(),
    razorpay_payment_id: Joi.string().trim().required(),
    razorpay_signature: Joi.string().trim().required(),
  }),
});

export const rechargeStatusParamsValidator = celebrate({
  [Segments.PARAMS]: Joi.object().keys({
    orderId: Joi.string().trim().required(),
  }),
});

export const transactionsQueryValidator = celebrate({
  [Segments.QUERY]: Joi.object().keys({
    limit: Joi.number().integer().min(1).max(100).optional().default(20),
    offset: Joi.number().integer().min(0).optional().default(0),
    type: Joi.string().valid('CREDIT', 'DEBIT', 'ADJUSTMENT', 'ALL').optional().default('ALL'),
    source: Joi.string()
      .valid('RECHARGE', 'COMPLETED_RIDE', 'ADMIN_ADJUSTMENT', 'REFERRAL_REWARD', 'PROMO_BONUS', 'ALL')
      .optional()
      .default('ALL'),
  }),
});

export const rideDeductionValidator = celebrate({
  [Segments.BODY]: Joi.object().keys({
    ride_id: Joi.string().uuid().required(),
    driver_id: Joi.string().uuid().optional(),
    idempotency_key: Joi.string().trim().max(128).optional(),
  }),
});

export const adminAdjustWalletValidator = celebrate({
  [Segments.BODY]: Joi.object().keys({
    driver_id: Joi.string().uuid().required(),
    adjustment_type: Joi.string().valid('CREDIT', 'DEBIT').required(),
    amount: Joi.number().positive().precision(2).required(),
    reason: Joi.string().trim().min(3).max(500).required(),
    idempotency_key: Joi.string().trim().max(128).optional(),
  }),
});

export const adminRechargePlanValidator = celebrate({
  [Segments.BODY]: Joi.object().keys({
    plan_name: Joi.string().trim().min(2).max(100).required(),
    description: Joi.string().trim().max(500).allow('', null).optional(),
    recharge_amount: Joi.number().positive().precision(2).required(),
    conversion_multiplier: Joi.number().positive().precision(2).optional().default(10),
    ride_value: Joi.number().positive().precision(2).optional(),
    is_active: Joi.boolean().optional().default(true),
    display_order: Joi.number().integer().min(0).optional().default(0),
  }),
});

export const adminUpdateConfigValidator = celebrate({
  [Segments.BODY]: Joi.object().keys({
    low_balance_threshold: Joi.number().min(0).optional(),
    min_required_balance: Joi.number().min(0).optional(),
    default_conversion_multiplier: Joi.number().positive().optional(),
    deduction_mode: Joi.string().valid('PERCENTAGE', 'FLAT', 'PLATFORM_FEE', 'TOTAL_FARE').optional(),
    commission_percentage: Joi.number().min(0).max(100).optional(),
    flat_ride_charge: Joi.number().min(0).optional(),
    min_ride_charge: Joi.number().min(0).optional(),
    max_ride_charge: Joi.number().min(0).allow(null).optional(),
    use_trip_platform_fee: Joi.boolean().optional(),
  }),
});
