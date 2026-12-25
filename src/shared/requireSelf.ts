import { Request, Response, NextFunction } from 'express';

type AppRole = 'customer' | 'driver';
// The base no-unused-vars rule misreads parameter names in function types.
// eslint-disable-next-line no-unused-vars
type Middleware = (req: Request, res: Response, next: NextFunction) => unknown;

/** Marks a middleware as an access gate, so a test can check that every route has one. */
const gate = <T extends Middleware>(name: string, fn: T): T => Object.assign(fn, { gate: name });

/**
 * Only lets the logged-in user act on their own record: the route param named `param`
 * must equal the JWT's id. When `role` is given and the token carries a role, it must match,
 * so a customer token cannot reach a driver wallet that happens to share the same id.
 *
 * Must run after `isAuthenticated`. Requests authenticated with the internal service
 * API key (admin backend) carry no app user and are refused here: admin tools use the
 * /admin/* routes instead.
 */
export const requireSelf = (param: string, role?: AppRole) =>
  gate('requireSelf', (req: Request, res: Response, next: NextFunction) => {
    const caller = (req as any).user as { id?: string; role?: string } | undefined;

    if (!caller?.id) {
      return res.status(401).json({
        statusCode: 401,
        success: false,
        message: 'Unauthorized',
        code: 'NO_APP_USER',
      });
    }

    const roleMismatch = role && caller.role && caller.role !== role;
    if (roleMismatch || String(req.params[param] ?? '') !== String(caller.id)) {
      return res.status(403).json({
        statusCode: 403,
        success: false,
        message: 'You can only access your own wallet',
        code: 'FORBIDDEN_NOT_OWNER',
      });
    }

    next();
  });

/** App logins only ever carry these roles (the login validator allows nothing else). */
const APP_ROLES = new Set(['customer', 'driver']);

/** A token from the admin panel: it shares the signing secret but carries an admin role. */
export const isAdminCaller = (req: Request) => {
  const role = (req as any).user?.role as string | undefined;
  return !!role && !APP_ROLES.has(role);
};

/**
 * The account's owner, or an admin. For the rider's own-account routes (profile, update,
 * deletion, documents), which the admin panel may also reach through the admin backend.
 */
export const requireSelfOrAdmin = (param: string, role: AppRole) =>
  gate('requireSelfOrAdmin', (req: Request, res: Response, next: NextFunction) => {
    if (isAdminCaller(req)) return next();
    const caller = (req as any).user as { id?: string; role?: string } | undefined;
    if (!caller?.id) {
      return res.status(401).json({ statusCode: 401, success: false, message: 'Unauthorized', code: 'NO_APP_USER' });
    }
    if ((caller.role && caller.role !== role) || String(req.params[param] ?? '') !== String(caller.id)) {
      return res.status(403).json({
        statusCode: 403,
        success: false,
        message: 'You can only access your own account',
        code: 'FORBIDDEN_NOT_OWNER',
      });
    }
    next();
  });

/** Admin tools only (listing, searching, blocking, suspending): no rider or driver login. */
export const adminOnly = gate('adminOnly', (req: Request, res: Response, next: NextFunction) => {
  if (isAdminCaller(req)) return next();
  return res.status(403).json({ statusCode: 403, success: false, message: 'Forbidden', code: 'ADMIN_ONLY' });
});
