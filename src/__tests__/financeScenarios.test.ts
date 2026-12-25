/**
 * End-to-end finance scenarios against an in-process Postgres (PGlite) with the real
 * finance migrations and services. No server, Redis or Razorpay: a wallet top-up is
 * stood in for by the repository credit the verified top-up flow calls.
 *
 * Rules under test (see the finance plan):
 *  - penalties are paid from the wallet only; if it is short, top up first, then pay;
 *  - refunds are credited only to the customer wallet / driver main wallet;
 *  - a customer is never charged automatically; a pending-review penalty never blocks;
 *  - after-arrival customer cancellation credits the driver's main wallet on approval,
 *    and the driver keeps it even if the penalty is waived;
 *  - every wallet balance equals the sum of its ledger (nightly reconciliation).
 */
import fs from 'fs';
import path from 'path';

declare const jest: any;
jest.setTimeout(120000);

// Filled in beforeAll; the mocked database module forwards to it.
const mockDb: { query?: (sql: string, params?: any[]) => Promise<any>; getClient?: () => Promise<any> } = {};
jest.mock('../shared/database', () => ({
  query: (sql: string, params?: any[]) => mockDb.query!(sql, params),
  getClient: () => mockDb.getClient!(),
}));

import { CancellationFeeService } from '../modules/finance/cancellation-fee.service';
import { PenaltyService } from '../modules/finance/penalty.service';
import { EligibilityService } from '../modules/finance/eligibility.service';
import { FinancePaymentService } from '../modules/finance/finance-payment.service';
import { RefundService } from '../modules/finance/refund.service';
import { FinanceConfigService } from '../modules/finance/finance-config.service';
import { FinanceSettingsService } from '../modules/finance/finance-settings.service';
import { ReconciliationService } from '../modules/finance/reconciliation.service';
import { UserRepository } from '../modules/users/user.repository';
import { DriverRepository } from '../modules/drivers/driver.repository';

const MIGRATIONS = path.join(__dirname, '../database/migrations');
let db: any;

const one = async (sql: string, p?: any[]) => (await db.query(sql, p)).rows[0];
const errOf = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return null;
  } catch (e: any) {
    return e;
  }
};
const setConfig = async (patch: Record<string, unknown>) => {
  await db.query(`UPDATE system_config SET value = value || $1::jsonb WHERE key = 'finance_config'`, [
    JSON.stringify(patch),
  ]);
  FinanceConfigService.clearCache();
};

// People and trips. Opening balances go through a ledger row so reconciliation holds.
const newUser = async (rupees = 0) => {
  const id = (await one(`INSERT INTO users DEFAULT VALUES RETURNING id`)).id;
  await db.query(`INSERT INTO user_wallets (user_id, balance) VALUES ($1, $2)`, [id, rupees]);
  if (rupees)
    await db.query(
      `INSERT INTO user_wallet_transactions (user_id, amount, transaction_type, description) VALUES ($1, $2, 'OPENING', 'test')`,
      [id, rupees]
    );
  return id as string;
};
const newDriver = async (rupees = 0) => {
  const id = (await one(`INSERT INTO drivers DEFAULT VALUES RETURNING id`)).id;
  await db.query(`INSERT INTO driver_wallets (driver_id, balance) VALUES ($1, $2)`, [id, rupees]);
  if (rupees)
    await db.query(
      `INSERT INTO driver_wallet_transactions (driver_id, amount, transaction_type, description) VALUES ($1, $2, 'OPENING', 'test')`,
      [id, rupees]
    );
  return id as string;
};
let tripNo = 0;
const newTrip = async (userId: string, driverId: string | null, paidRupees = 0) =>
  (
    await one(
      `INSERT INTO trips (trip_code, user_id, driver_id, payment_status, paid_amount)
       VALUES ($1, $2, $3, $4, $5) RETURNING trip_id`,
      [`T2D-${++tripNo}`, userId, driverId, paidRupees > 0 ? 'PAID' : 'PENDING', paidRupees]
    )
  ).trip_id as string;

const uBal = async (id: string) => Number((await one(`SELECT balance FROM user_wallets WHERE user_id = $1`, [id])).balance);
const dBal = async (id: string) => Number((await one(`SELECT balance FROM driver_wallets WHERE driver_id = $1`, [id])).balance);
const pen = (id: string) => one(`SELECT * FROM penalties WHERE id = $1`, [id]);
const C = (id: string) => ({ id, partyType: 'CUSTOMER' as const });
const D = (id: string) => ({ id, partyType: 'DRIVER' as const });
const topupUser = (id: string, rupees: number, ref: string) =>
  UserRepository.addToWallet(id, rupees, 'WALLET_TOPUP', 'Top-up', undefined, ref);
const topupDriver = (id: string, rupees: number, ref: string) =>
  DriverRepository.addToWallet(id, rupees, 'TOPUP', 'Top-up', undefined, ref);

/** Customer cancels after the driver arrived (₹70 in the seed policy). */
const customerCancelsAfterArrival = async (userId: string, driverId: string, extra: Record<string, unknown> = {}) => {
  const tripId = (extra.tripId as string) || (await newTrip(userId, driverId));
  return CancellationFeeService.record({
    tripId,
    userId,
    driverId,
    previousStatus: 'ARRIVED',
    cancelledBy: 'USER',
    cancelReason: 'CHANGED_MY_MIND',
    acceptedAt: new Date(Date.now() - 10 * 60 * 1000),
    tripCancelled: true,
    idempotencyKey: `cancel:${tripId}`,
    ...extra,
  } as any);
};
/** Driver cancels an accepted ride without a valid reason (₹50 in the seed policy). */
const driverCancelsAccepted = async (userId: string, driverId: string) => {
  const tripId = await newTrip(userId, driverId);
  return CancellationFeeService.record({
    tripId,
    userId,
    driverId,
    previousStatus: 'ACCEPTED',
    cancelledBy: 'DRIVER',
    cancelReason: 'PICKUP_TOO_FAR',
    acceptedAt: new Date(Date.now() - 10 * 60 * 1000),
    tripCancelled: true,
    idempotencyKey: `cancel:${tripId}`,
  } as any);
};

beforeAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { PGlite } = require('@electric-sql/pglite');
  db = new PGlite();
  // One connection: serialise "clients" so each transaction runs alone, like a pool of one.
  let chain: Promise<void> = Promise.resolve();
  const q = (sql: string, params?: any[]) =>
    db.query(sql, params).then((r: any) => ({ ...r, rowCount: r.affectedRows ?? r.rows.length }));
  mockDb.query = q;
  mockDb.getClient = async () => {
    let release!: () => void;
    const prev = chain;
    chain = new Promise<void>((r) => (release = r));
    await prev;
    return { query: q, release };
  };

  await db.exec(fs.readFileSync(path.join(__dirname, 'fixtures/finance-base-schema.sql'), 'utf8'));
  for (const m of ['20261224000003_wallet_topup_unique_reference.sql', '20261224000004_finance_core.sql'])
    await db.exec(fs.readFileSync(path.join(MIGRATIONS, m), 'utf8'));
  await setConfig({
    enforcement_mode: 'ENFORCE',
    driver_min_balance_enabled: true,
    driver_min_wallet_balance_paise: 20000,
    admin_review_enabled: false,
  });
});

afterAll(async () => {
  await db?.close();
});

describe('customer cancellation penalty (wallet-only payment)', () => {
  it('a first-time customer with ₹0 wallet can book', async () => {
    const cust = await newUser(0);
    expect((await EligibilityService.customerBooking(cust)).eligible).toBe(true);
  });

  it('after arrival: ₹70 owed, booking blocked, driver credited ₹70 at once', async () => {
    const cust = await newUser(0);
    const drv = await newDriver(0);
    const r = await customerCancelsAfterArrival(cust, drv);
    expect(r.penalty.status).toBe('APPROVED');
    expect(Number(r.penalty.outstanding_paise)).toBe(7000);
    expect(await dBal(drv)).toBe(70);

    const e = await EligibilityService.customerBooking(cust);
    expect(e).toMatchObject({ eligible: false, code: 'OUTSTANDING_PENALTY', outstanding_penalty_paise: 7000, required_topup_paise: 7000 });
    expect((await errOf(() => EligibilityService.assertCustomerCanBook(cust)))?.code).toBe('OUTSTANDING_PENALTY');

    // Repeating the same cancel does nothing new
    const again = await customerCancelsAfterArrival(cust, drv, { tripId: r.penalty.trip_id });
    expect(again.recorded).toBe(false);
    expect(await dBal(drv)).toBe(70);
  });

  it('wallet ₹30, owes ₹70: top up ₹40, then pay from wallet; never auto-deducted', async () => {
    const cust = await newUser(30);
    const r = await customerCancelsAfterArrival(cust, await newDriver(0));
    const e = await EligibilityService.customerBooking(cust);
    expect(e.payable_from_wallet_paise).toBe(3000);
    expect(e.required_topup_paise).toBe(4000);
    expect(await uBal(cust)).toBe(30); // not touched by itself

    await topupUser(cust, 40, 'pay_cust_topup_1');
    expect(await uBal(cust)).toBe(70);
    expect(Number((await pen(r.penalty.id)).outstanding_paise)).toBe(7000); // top-up alone pays nothing

    const paid = await FinancePaymentService.payFromWallet(C(cust), { idempotencyKey: 'tap-cust-0001' });
    expect(paid).toMatchObject({ already_processed: false, paid_paise: 7000, still_owed_paise: 0 });
    expect(await uBal(cust)).toBe(0);
    expect((await pen(r.penalty.id)).status).toBe('PAID');
    expect((await EligibilityService.customerBooking(cust)).eligible).toBe(true);
  });

  it('partial pay, double tap with the same key is a no-op, a new tap pays the rest', async () => {
    const cust = await newUser(50);
    const r = await customerCancelsAfterArrival(cust, await newDriver(0));
    const first = await FinancePaymentService.payFromWallet(C(cust), { idempotencyKey: 'tap-part-0001' });
    expect(first).toMatchObject({ paid_paise: 5000, still_owed_paise: 2000 });
    expect((await pen(r.penalty.id)).status).toBe('PARTIALLY_PAID');
    expect((await EligibilityService.customerBooking(cust)).eligible).toBe(false);

    await topupUser(cust, 20, 'pay_cust_topup_2');
    const dup = await FinancePaymentService.payFromWallet(C(cust), { idempotencyKey: 'tap-part-0001' });
    expect(dup.already_processed).toBe(true);
    expect(await uBal(cust)).toBe(20);

    const second = await FinancePaymentService.payFromWallet(C(cust), { idempotencyKey: 'tap-part-0002' });
    expect(second).toMatchObject({ paid_paise: 2000, still_owed_paise: 0 });
    expect((await pen(r.penalty.id)).status).toBe('PAID');
    const rows = await db.query(
      `SELECT count(*)::int n FROM user_wallet_transactions WHERE user_id = $1 AND transaction_type = 'PENALTY_PAYMENT'`,
      [cust]
    );
    expect(rows.rows[0].n).toBe(2);
  });

  it('a penalty pending review never blocks; approval then blocks and credits the driver', async () => {
    const cust = await newUser(0);
    const drv = await newDriver(0);
    const r = await customerCancelsAfterArrival(cust, drv, { cancelReason: 'PERSONAL_EMERGENCY' });
    expect(r.penalty.status).toBe('PENDING_REVIEW');
    expect((await EligibilityService.customerBooking(cust)).eligible).toBe(true);
    expect(await dBal(drv)).toBe(0);

    await PenaltyService.approve(r.penalty.id, null, 'Not an emergency');
    expect((await EligibilityService.customerBooking(cust)).eligible).toBe(false);
    expect(await dBal(drv)).toBe(70);
  });

  it('the same penalty approved twice: one wins, the driver is credited once', async () => {
    const cust = await newUser(0);
    const drv = await newDriver(0);
    const r = await customerCancelsAfterArrival(cust, drv, { cancelReason: 'PERSONAL_EMERGENCY' });
    const results = await Promise.allSettled([
      PenaltyService.approve(r.penalty.id, null, 'a'),
      PenaltyService.approve(r.penalty.id, null, 'b'),
    ]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await dBal(drv)).toBe(70);
  });

  it('admin waives: nothing owed, audited, and the driver keeps the ₹70', async () => {
    const cust = await newUser(0);
    const drv = await newDriver(0);
    const r = await customerCancelsAfterArrival(cust, drv);
    const w = await PenaltyService.waive(r.penalty.id, null, 'Customer had a medical emergency');
    expect(w.status).toBe('WAIVED');
    expect(Number(w.outstanding_paise)).toBe(0);
    expect((await EligibilityService.customerBooking(cust)).eligible).toBe(true);
    expect(await dBal(drv)).toBe(70);
    const audit = await one(
      `SELECT count(*)::int n FROM admin_audit_logs WHERE action = 'PENALTY_WAIVED' AND entity_id = $1`,
      [r.penalty.id]
    );
    expect(audit.n).toBe(1);
  });
});

describe('driver main wallet: penalties and minimum balance', () => {
  it('wallet ₹500, penalty ₹50: ₹450 left and still eligible', async () => {
    const drv = await newDriver(500);
    const r = await driverCancelsAccepted(await newUser(0), drv);
    expect(r.penalty.status).toBe('PAID');
    expect(await dBal(drv)).toBe(450);
    expect((await EligibilityService.driverRides(drv)).eligible).toBe(true);
  });

  it('wallet ₹20, penalty ₹50: ₹20 taken, ₹30 owed, top up ₹230, pay from wallet, eligible', async () => {
    const drv = await newDriver(20);
    const r = await driverCancelsAccepted(await newUser(0), drv);
    expect(r.penalty.status).toBe('PARTIALLY_PAID');
    expect(Number(r.penalty.outstanding_paise)).toBe(3000);
    expect(await dBal(drv)).toBe(0); // never negative

    const e = await EligibilityService.driverRides(drv);
    expect(e).toMatchObject({ eligible: false, code: 'PAYMENT_REQUIRED', required_topup_paise: 23000 });
    expect(e.reasons).toEqual(['OUTSTANDING_PENALTY', 'BELOW_MINIMUM_BALANCE']);
    expect((await errOf(() => EligibilityService.assertDriverCanTakeRides(drv)))?.code).toBe('PAYMENT_REQUIRED');

    await topupDriver(drv, 230, 'pay_drv_topup_1');
    expect((await EligibilityService.driverRides(drv)).eligible).toBe(false); // still owes until paid
    const paid = await FinancePaymentService.payFromWallet(D(drv), { idempotencyKey: 'tap-drv-00001' });
    expect(paid).toMatchObject({ paid_paise: 3000 });
    expect(await dBal(drv)).toBe(200);
    expect((await EligibilityService.driverRides(drv)).eligible).toBe(true);
  });

  it('penalty cleared but wallet below minimum: still cannot take rides until topped up', async () => {
    const drv = await newDriver(60);
    await driverCancelsAccepted(await newUser(0), drv); // ₹50 taken, ₹10 left
    const e = await EligibilityService.driverRides(drv);
    expect(e.outstanding_penalty_paise).toBe(0);
    expect(e.reasons).toEqual(['BELOW_MINIMUM_BALANCE']);
    expect(e.required_topup_paise).toBe(19000);
    await topupDriver(drv, 190, 'pay_drv_topup_2');
    expect((await EligibilityService.driverRides(drv)).eligible).toBe(true);
  });

  it('reversal of a deducted penalty credits the wallet back, once, with an audit row', async () => {
    const drv = await newDriver(20);
    const r = await driverCancelsAccepted(await newUser(0), drv);
    const rev = await PenaltyService.reverse(r.penalty.id, null, 'Customer gave a wrong pickup address');
    expect(rev.status).toBe('REVERSED');
    expect(await dBal(drv)).toBe(20);
    expect((await errOf(() => PenaltyService.reverse(r.penalty.id, null, 'second attempt')))?.code).toBe('INVALID_STATE');
    const audit = await one(`SELECT count(*)::int n FROM admin_audit_logs WHERE action = 'PENALTY_REVERSED' AND entity_id = $1`, [
      r.penalty.id,
    ]);
    expect(audit.n).toBe(1);
  });
});

describe('refunds go to the wallet only', () => {
  it('admin refund ₹470 is a REFUND_CREDIT; approving twice credits once', async () => {
    const cust = await newUser(0);
    const trip = await newTrip(cust, null, 500);
    const c = await RefundService.create({
      partyType: 'CUSTOMER',
      partyId: cust,
      tripId: trip,
      refundPaise: 47000,
      reason: 'Driver did not complete the ride',
      adminId: null,
      idempotencyKey: 'refund-test-0001',
    } as any);
    expect(c.refund.status).toBe('PENDING');
    expect(await uBal(cust)).toBe(0);

    await RefundService.approve(c.refund.id, null);
    await RefundService.approve(c.refund.id, null);
    expect(await uBal(cust)).toBe(470);
    const rows = await db.query(
      `SELECT count(*)::int n FROM user_wallet_transactions WHERE user_id = $1 AND transaction_type = 'REFUND_CREDIT'`,
      [cust]
    );
    expect(rows.rows[0].n).toBe(1);
  });

  it('refund more than paid, or for an unpaid trip, is refused', async () => {
    const cust = await newUser(0);
    const base = { partyType: 'CUSTOMER', partyId: cust, reason: 'Refund test reason', adminId: null } as const;
    const paidTrip = await newTrip(cust, null, 100);
    expect(
      (await errOf(() => RefundService.create({ ...base, tripId: paidTrip, refundPaise: 10001, idempotencyKey: 'refund-test-0002' } as any)))?.code
    ).toBe('REFUND_MORE_THAN_PAID');
    const unpaid = await newTrip(cust, null, 0);
    expect(
      (await errOf(() => RefundService.create({ ...base, tripId: unpaid, refundPaise: 100, idempotencyKey: 'refund-test-0003' } as any)))?.code
    ).toBe('TRIP_NOT_PAID');
  });

  it('a cancelled paid trip is refunded in full to the wallet; the penalty stays separate', async () => {
    const cust = await newUser(0);
    const drv = await newDriver(0);
    const trip = await newTrip(cust, drv, 300);
    const r = await customerCancelsAfterArrival(cust, drv, { tripId: trip });
    expect(r.refund?.status).toBe('CREDITED');
    expect(await uBal(cust)).toBe(300);
    expect(Number(r.penalty.outstanding_paise)).toBe(7000);
    expect((await EligibilityService.customerBooking(cust)).payable_from_wallet_paise).toBe(7000);
  });
});

describe('policy versions and modes', () => {
  it('a cancellation keeps the policy version it was charged under', async () => {
    const cust = await newUser(0);
    const before = await customerCancelsAfterArrival(cust, await newDriver(0));
    const rc1 = await one(`SELECT policy_version, computed_fee_paise FROM ride_cancellations WHERE trip_id = $1`, [
      before.penalty.trip_id,
    ]);

    const active = await FinanceConfigService.getActivePolicy();
    const rules = JSON.parse(JSON.stringify(active!.rules));
    rules.customer.fees_paise.AFTER_ARRIVAL = 9000;
    const v2 = await FinanceSettingsService.publishPolicy(rules, null, 'Raise after-arrival fee');
    expect(v2.version).toBe(rc1.policy_version + 1);

    const after = await customerCancelsAfterArrival(await newUser(0), await newDriver(0));
    expect(Number(after.penalty.amount_paise)).toBe(9000);
    const old = await one(`SELECT policy_version, computed_fee_paise FROM ride_cancellations WHERE trip_id = $1`, [
      before.penalty.trip_id,
    ]);
    expect(old).toEqual(rc1);
  });

  it('SHADOW records the cancellation but charges, credits and blocks nobody', async () => {
    const cust = await newUser(0);
    const drv = await newDriver(0);
    await customerCancelsAfterArrival(cust, drv); // ENFORCE: owes
    await setConfig({ enforcement_mode: 'SHADOW' });
    try {
      const cust2 = await newUser(0);
      const drv2 = await newDriver(0);
      const r = await customerCancelsAfterArrival(cust2, drv2);
      expect(r.recorded).toBe(true);
      expect(r.penalty).toBeFalsy();
      expect(await dBal(drv2)).toBe(0);
      expect((await EligibilityService.customerBooking(cust)).eligible).toBe(true); // old penalty does not block
      expect((await EligibilityService.driverRides(drv)).reasons).not.toContain('OUTSTANDING_PENALTY');
    } finally {
      await setConfig({ enforcement_mode: 'ENFORCE' });
    }
  });
});

describe('nightly reconciliation', () => {
  it('everything above reconciles: wallets = ledgers, penalties = settlements, flags, refunds', async () => {
    const report = await ReconciliationService.run();
    expect(report.issues).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it('reports a wallet whose balance was changed outside the ledger', async () => {
    const cust = await newUser(100);
    await db.query(`UPDATE user_wallets SET balance = balance + 5 WHERE user_id = $1`, [cust]);
    const report = await ReconciliationService.run();
    expect(report.ok).toBe(false);
    expect(report.issues).toEqual([
      expect.objectContaining({ check: 'wallet_vs_ledger', party_type: 'CUSTOMER', party_id: cust, expected: 10000, actual: 10500 }),
    ]);
    await db.query(`UPDATE user_wallets SET balance = balance - 5 WHERE user_id = $1`, [cust]);
  });

  it('reports a stale blocked flag', async () => {
    const drv = await newDriver(500);
    await db.query(`UPDATE drivers SET has_unpaid_penalty = true WHERE id = $1`, [drv]);
    const report = await ReconciliationService.run();
    expect(report.counts.blocked_flag).toBe(1);
    await db.query(`UPDATE drivers SET has_unpaid_penalty = false WHERE id = $1`, [drv]);
    expect((await ReconciliationService.run()).ok).toBe(true);
  });
});
