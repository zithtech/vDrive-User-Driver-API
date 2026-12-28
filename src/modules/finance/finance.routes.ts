import { NextFunction, Request, Response, Router } from 'express';
import { Joi, celebrate, Segments } from 'celebrate';
import isServiceAuthenticated from '../../shared/serviceAuthentication';
import { query } from '../../shared/database';
import { successResponse } from '../../shared/errorHandler';
import { EligibilityService } from './eligibility.service';
import { PenaltyService } from './penalty.service';
import { FinancePaymentService } from './finance-payment.service';
import { RefundService } from './refund.service';
import { FinanceSettingsService } from './finance-settings.service';
import { ReconciliationService } from './reconciliation.service';

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).catch(next);

const caller = (req: Request) => {
  const u = (req as any).user as { id?: string; role?: string } | undefined;
  if (!u?.id) throw { statusCode: 401, message: 'Unauthorized', code: 'NO_APP_USER' };
  return { id: u.id, partyType: u.role === 'driver' ? ('DRIVER' as const) : ('CUSTOMER' as const) };
};

/**
 * App routes, mounted at /api/finance after isAuthenticated.
 * Always about the caller (ids come from the token, never the URL).
 */
export const financeAppRouter = Router();

/** Customer: can I book? Driver: can I accept rides (main-wallet side)? */
financeAppRouter.get(
  '/me/eligibility',
  wrap(async (req, res) => {
    const me = caller(req);
    const data =
      me.partyType === 'DRIVER'
        ? await EligibilityService.driverRides(me.id)
        : await EligibilityService.customerBooking(me.id);
    return successResponse(res, 200, data.eligible ? 'Eligible' : 'Payment required', data);
  })
);

/** All my cancellation penalties, newest first, with what is still owed. */
financeAppRouter.get(
  '/me/penalties',
  wrap(async (req, res) => {
    const me = caller(req);
    const r = await query(
      `SELECT p.id, p.trip_id, t.trip_code, p.reason, p.amount_paise, p.outstanding_paise, p.status,
              p.created_at, p.reviewed_at
         FROM penalties p LEFT JOIN trips t ON t.trip_id = p.trip_id
        WHERE p.party_type = $1 AND p.party_id = $2
        ORDER BY p.created_at DESC LIMIT 100`,
      [me.partyType, me.id]
    );
    return successResponse(res, 200, 'Penalties', r.rows);
  })
);

/** My refunds (always credited to my wallet). */
financeAppRouter.get(
  '/me/refunds',
  wrap(async (req, res) => {
    const me = caller(req);
    const r = await query(
      `SELECT r.id, r.trip_id, t.trip_code, r.refund_paise, r.reason, r.status, r.created_at, r.approved_at
         FROM refunds r LEFT JOIN trips t ON t.trip_id = r.trip_id
        WHERE r.party_type = $1 AND r.party_id = $2 AND r.status <> 'REJECTED'
        ORDER BY r.created_at DESC LIMIT 100`,
      [me.partyType, me.id]
    );
    return successResponse(res, 200, 'Refunds', r.rows);
  })
);

/** "Pay from wallet": only on the person's request. idempotency_key makes a double tap safe. */
financeAppRouter.post(
  '/me/penalties/pay-from-wallet',
  celebrate({
    [Segments.BODY]: Joi.object({
      idempotency_key: Joi.string().min(8).max(64).required(),
      penalty_ids: Joi.array().items(Joi.string().uuid()).max(50),
    }),
  }),
  wrap(async (req, res) => {
    const data = await FinancePaymentService.payFromWallet(caller(req), {
      idempotencyKey: req.body.idempotency_key,
      penaltyIds: req.body.penalty_ids,
    });
    return successResponse(
      res,
      200,
      data.already_processed ? 'Already processed' : 'Paid from wallet',
      data
    );
  })
);

/**
 * Admin routes, mounted at /api/admin/finance. Internal service key only
 * (called by the admin backend, which checks the admin's permissions and passes x-admin-id).
 */
export const financeAdminRouter = Router();
financeAdminRouter.use(isServiceAuthenticated);
// Every admin money action is attributed: the admin backend must pass its admin's id.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
financeAdminRouter.use((req: Request, res: Response, next: NextFunction) => {
  if (req.method === 'GET') return next();
  if (!UUID_RE.test(String((req as any).adminId || ''))) {
    return res.status(400).json({
      success: false,
      code: 'ADMIN_ID_REQUIRED',
      message: 'x-admin-id (admin UUID) is required',
    });
  }
  return next();
});

const idParam = celebrate({
  [Segments.PARAMS]: Joi.object({ id: Joi.string().uuid().required() }),
});
const noteBody = celebrate({
  [Segments.BODY]: Joi.object({ note: Joi.string().trim().max(500).allow('') }),
});
const reasonBody = celebrate({
  [Segments.BODY]: Joi.object({ reason: Joi.string().trim().min(5).max(500).required() }),
});
const adminId = (req: Request) => ((req as any).adminId as string) || null;

financeAdminRouter.post(
  '/penalties/:id/approve',
  idParam,
  noteBody,
  wrap(async (req, res) =>
    successResponse(
      res,
      200,
      'Penalty approved',
      await PenaltyService.approve(String(req.params.id), adminId(req), req.body?.note)
    )
  )
);
financeAdminRouter.post(
  '/penalties/:id/reject',
  idParam,
  reasonBody,
  wrap(async (req, res) =>
    successResponse(
      res,
      200,
      'Penalty rejected',
      await PenaltyService.reject(String(req.params.id), adminId(req), req.body.reason)
    )
  )
);
financeAdminRouter.post(
  '/penalties/:id/waive',
  idParam,
  reasonBody,
  wrap(async (req, res) =>
    successResponse(
      res,
      200,
      'Penalty waived',
      await PenaltyService.waive(String(req.params.id), adminId(req), req.body.reason)
    )
  )
);
financeAdminRouter.post(
  '/penalties/:id/reverse',
  idParam,
  reasonBody,
  wrap(async (req, res) =>
    successResponse(
      res,
      200,
      'Penalty reversed',
      await PenaltyService.reverse(String(req.params.id), adminId(req), req.body.reason)
    )
  )
);

/** Refund into a customer's wallet or a driver's main wallet. */
financeAdminRouter.post(
  '/refunds',
  celebrate({
    [Segments.BODY]: Joi.object({
      party_type: Joi.string().valid('CUSTOMER', 'DRIVER').required(),
      party_id: Joi.string().uuid().required(),
      trip_id: Joi.string().uuid().allow(null),
      refund_paise: Joi.number().integer().min(1).max(10000000).required(),
      reason: Joi.string().trim().min(5).max(500).required(),
      idempotency_key: Joi.string().min(8).max(100).required(),
      approve_now: Joi.boolean().default(false),
    }),
  }),
  wrap(async (req, res) => {
    const b = req.body;
    const data = await RefundService.create({
      partyType: b.party_type,
      partyId: b.party_id,
      tripId: b.trip_id || null,
      refundPaise: b.refund_paise,
      reason: b.reason,
      idempotencyKey: b.idempotency_key,
      approveNow: b.approve_now,
      adminId: adminId(req),
    });
    return successResponse(
      res,
      data.already_processed ? 200 : 201,
      data.already_processed ? 'Already processed' : 'Refund created',
      data.refund
    );
  })
);
financeAdminRouter.post(
  '/refunds/:id/approve',
  idParam,
  noteBody,
  wrap(async (req, res) =>
    successResponse(
      res,
      200,
      'Refund credited to wallet',
      await RefundService.approve(String(req.params.id), adminId(req), req.body?.note)
    )
  )
);
financeAdminRouter.post(
  '/refunds/:id/reject',
  idParam,
  reasonBody,
  wrap(async (req, res) =>
    successResponse(
      res,
      200,
      'Refund rejected',
      await RefundService.reject(String(req.params.id), adminId(req), req.body.reason)
    )
  )
);

// ---------------------------------------------------------------------------
// Settings and cancellation policy
// ---------------------------------------------------------------------------
const MAX_FEE_PAISE = 1000000; // ₹10,000
const fee = Joi.number().integer().min(0).max(MAX_FEE_PAISE).required();
const stageFees = Joi.object({
  BEFORE_ACCEPT: fee,
  AFTER_ACCEPT: fee,
  AFTER_ARRIVAL: fee,
}).required();
const reasonList = Joi.array()
  .items(
    Joi.string()
      .trim()
      .uppercase()
      .pattern(/^[A-Z0-9_]+$/)
      .max(50)
  )
  .max(50)
  .unique()
  .required();
const policyRules = Joi.object({
  customer: Joi.object({
    free_window_seconds: Joi.number().integer().min(0).max(3600).required(),
    fees_paise: stageFees,
    mid_trip: Joi.string().valid('REVIEW', 'NO_FEE').required(),
  }).required(),
  driver: Joi.object({
    fees_paise: stageFees,
    mid_trip: Joi.string().valid('REVIEW', 'NO_FEE').required(),
  }).required(),
  driver_compensation: Joi.object({
    enabled: Joi.boolean().required(),
    percent: Joi.number().integer().min(0).max(100).required(),
    stages: Joi.array()
      .items(Joi.string().valid('AFTER_ACCEPT', 'AFTER_ARRIVAL'))
      .unique()
      .required(),
    // Only these are implemented: credited on approval, kept by the driver on waiver.
    credit_timing: Joi.string().valid('ON_APPROVAL').required(),
    keep_on_waiver: Joi.boolean().valid(true).required(),
  }).required(),
  penalty_free_reasons: Joi.object({ customer: reasonList, driver: reasonList }).required(),
  review_required_reasons: Joi.object({ customer: reasonList, driver: reasonList }).required(),
  auto_approve: Joi.boolean().required(),
});

/** Runs the reconciliation checks now (read-only). The same checks run nightly at 3 AM. */
financeAdminRouter.get(
  '/reconciliation',
  wrap(async (_req, res) =>
    successResponse(res, 200, 'Reconciliation', await ReconciliationService.run())
  )
);
financeAdminRouter.get(
  '/config',
  wrap(async (_req, res) =>
    successResponse(res, 200, 'Finance settings', await FinanceSettingsService.getConfig())
  )
);
financeAdminRouter.put(
  '/config',
  celebrate({
    [Segments.BODY]: Joi.object({
      enforcement_mode: Joi.string().valid('OFF', 'SHADOW', 'ENFORCE'),
      driver_min_balance_enabled: Joi.boolean(),
      driver_min_wallet_balance_paise: Joi.number().integer().min(0).max(10000000),
      admin_review_enabled: Joi.boolean(),
      reason: Joi.string().trim().min(5).max(500).required(),
    }).min(2),
  }),
  wrap(async (req, res) => {
    const { reason, ...changes } = req.body;
    return successResponse(
      res,
      200,
      'Finance settings saved',
      await FinanceSettingsService.updateConfig(changes, adminId(req), reason)
    );
  })
);
financeAdminRouter.get(
  '/policies',
  wrap(async (_req, res) =>
    successResponse(res, 200, 'Cancellation policies', await FinanceSettingsService.listPolicies())
  )
);
/** Saves a new version and makes it active. Past cancellations keep their version. */
financeAdminRouter.post(
  '/policies',
  celebrate({
    [Segments.BODY]: Joi.object({
      rules: policyRules.required(),
      change_note: Joi.string().trim().min(5).max(500).required(),
    }),
  }),
  wrap(async (req, res) =>
    successResponse(
      res,
      201,
      'Cancellation policy published',
      await FinanceSettingsService.publishPolicy(req.body.rules, adminId(req), req.body.change_note)
    )
  )
);
