declare const jest: any;

/*
 * Who may use the /users routes. Every rider and driver token passes `isAuthenticated`, so each
 * route needs its own rule: the account's owner (or an admin token from the admin panel), or
 * admins only. The controller is stubbed: these tests are about the gate, not the handlers.
 */

jest.mock('../modules/users/user.controller', () => ({
  UserController: new Proxy(
    {},
    { get: (_t: unknown, name: string) => (_req: any, res: any) => res.status(200).json({ reached: name }) }
  ),
}));
jest.mock('../modules/drivers/driver-documents.routes', () => ({ __esModule: true, default: jest.requireActual('express').Router() }));

import express from 'express';
import request from 'supertest';
import userRoutes from '../modules/users/user.routes';
import { adminOnly, requireSelf, requireSelfOrAdmin } from '../shared/requireSelf';
import { publicUser, publicUsers, SECRET_USER_FIELDS } from '../modules/users/publicUser';

const ME = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';

/** The app with a stand-in for isAuthenticated: the caller comes from test headers. */
const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
  if (req.headers['x-id']) req.user = { id: req.headers['x-id'], role: req.headers['x-role'] || undefined };
  next();
});
app.use('/users', userRoutes);
// Validation errors are thrown to the error handler; report them as 400 like the real app.
// Express needs the four-argument form to treat this as the error handler.
// eslint-disable-next-line no-unused-vars, @typescript-eslint/no-unused-vars
app.use((err: any, _req: any, res: any, _next: any) => res.status(err?.statusCode || 400).json({ error: String(err?.message || err) }));

const as = (id: string, role?: string) => (r: request.Test) => {
  r.set('x-id', id);
  if (role) r.set('x-role', role);
  return r;
};
const rider = as(ME, 'customer');
const driver = as(ME, 'driver');
const admin = as('aaaaaaaa-2222-4333-8444-555555555555', 'super_admin');

const OWN: [string, string][] = [
  ['get', `/users/${ME}`],
  ['patch', `/users/update/${ME}`],
  ['delete', `/users/${ME}`],
  ['post', `/users/${ME}/delete/initiate`],
  ['post', `/users/${ME}/delete/cancel`],
  ['get', `/users/${ME}/delete/status`],
  ['post', `/users/documents/${ME}/upload-url`],
  ['delete', `/users/documents/${ME}/delete`],
];
const ADMIN: [string, string][] = [
  ['get', '/users/'],
  ['patch', `/users/block/${ME}`],
  ['patch', `/users/unblock/${ME}`],
  ['patch', `/users/disable/${ME}`],
  ['patch', `/users/enable/${ME}`],
  ['patch', `/users/suspend/${ME}`],
  ['patch', `/users/unsuspend/${ME}`],
];
const send = (method: string, path: string) => (request(app) as any)[method](path).send({});

describe('own-account routes', () => {
  for (const [method, path] of OWN) {
    // Past the gate, an empty body may still fail validation (400): only 401/403 mean refused.
    it(`${method.toUpperCase()} ${path.replace(ME, ':id')}: the rider themselves`, async () => {
      expect([401, 403]).not.toContain((await rider(send(method, path))).status);
    });
    it(`${method.toUpperCase()} ${path.replace(ME, ':id')}: not another rider`, async () => {
      const r = await rider(send(method, path.replace(ME, OTHER)));
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('FORBIDDEN_NOT_OWNER');
    });
    it(`${method.toUpperCase()} ${path.replace(ME, ':id')}: not a driver with the same id`, async () => {
      expect((await driver(send(method, path))).status).toBe(403);
    });
    it(`${method.toUpperCase()} ${path.replace(ME, ':id')}: an admin token`, async () => {
      expect([401, 403]).not.toContain((await admin(send(method, path.replace(ME, OTHER)))).status);
    });
  }

  it('deletion OTP check: only for your own account', async () => {
    const body = { otp: '1234', reason: 'x' };
    expect((await rider(request(app).post(`/users/${OTHER}/delete/verify-otp`).send(body))).status).toBe(403);
    expect((await rider(request(app).post(`/users/${ME}/delete/verify-otp`).send(body))).status).not.toBe(403);
  });
});

describe('admin-only routes', () => {
  for (const [method, path] of ADMIN) {
    it(`${method.toUpperCase()} ${path.replace(ME, ':id')}: refused for riders and drivers, open to admins`, async () => {
      expect((await rider(send(method, path))).status).toBe(403);
      expect((await driver(send(method, path))).status).toBe(403);
      expect((await admin(send(method, path))).status).toBe(200);
    });
  }
  it('search and add-user are admin only', async () => {
    expect((await rider(request(app).get('/users/search?q=a'))).status).toBe(403);
    expect([401, 403]).not.toContain((await admin(request(app).get('/users/search?q=a'))).status);
    expect((await rider(request(app).post('/users/add-user').send({}))).status).toBe(403);
  });
});

describe('every /users route has a gate', () => {
  // Routes that take the caller from the token itself, or name no user.
  const OPEN = new Set(['POST /update-fcm-token', 'PATCH /add-emergency-contacts']);
  const GATES = new Set(['adminOnly', 'requireSelfOrAdmin', 'requireSelf']);
  const routes = (userRoutes as any).stack
    .filter((l: any) => l.route)
    .map((l: any) => ({
      key: `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`,
      handlers: l.route.stack.map((s: any) => s.handle),
    }));

  it('finds the routes', () => expect(routes.length).toBeGreaterThan(25));
  for (const r of routes) {
    if (OPEN.has(r.key)) continue;
    it(r.key, () => {
      // Gates are tagged below; an untagged handler list means the route is open to every app user.
      expect(r.handlers.some((h: any) => GATES.has(h.gate))).toBe(true);
    });
  }
});

describe('the gates themselves', () => {
  const run = (mw: any, user: any, params: Record<string, string> = {}) => {
    const out = { status: 0, next: false, body: null as any };
    const res: any = { status: (s: number) => ((out.status = s), res), json: (b: any) => ((out.body = b), res) };
    mw({ user, params }, res, () => (out.next = true));
    return out;
  };
  it('no app user on the request: 401 from the own-account gates, 403 from adminOnly', () => {
    expect(run(requireSelf('id'), undefined, { id: ME }).status).toBe(401);
    expect(run(requireSelfOrAdmin('id', 'customer'), undefined, { id: ME }).status).toBe(401);
    expect(run(adminOnly, undefined).status).toBe(403);
  });
  it('a token without a role is treated as an app user, never as an admin', () => {
    expect(run(adminOnly, { id: ME }).status).toBe(403);
    expect(run(requireSelfOrAdmin('id', 'customer'), { id: ME }, { id: ME }).next).toBe(true);
    expect(run(requireSelfOrAdmin('id', 'customer'), { id: ME }, { id: OTHER }).status).toBe(403);
  });
});

describe('publicUser', () => {
  const row = {
    id: ME,
    full_name: 'A',
    password: 'h',
    reset_token: 't',
    reset_token_expiry: 'x',
    otp: '1234',
    wallet_pin: 'h',
    fcm_token: 'f',
    wallet_balance: 5,
  };
  it('drops every secret column and keeps the rest', () => {
    const out = publicUser(row) as Record<string, unknown>;
    for (const f of SECRET_USER_FIELDS) expect(out).not.toHaveProperty(f);
    expect(out).toEqual({ id: ME, full_name: 'A', wallet_balance: 5 });
    expect(row.password).toBe('h'); // the original is untouched
  });
  it('passes empty values through and maps lists', () => {
    expect(publicUser(null)).toBeNull();
    expect(publicUser(undefined)).toBeUndefined();
    expect(publicUsers([row, row]).every((u: any) => !('otp' in u))).toBe(true);
    expect(publicUsers(undefined)).toEqual([]);
  });
});
