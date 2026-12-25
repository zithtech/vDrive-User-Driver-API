declare const jest: any;

import { parseFinanceConfig } from '../modules/finance/finance-config.service';
import {
  DEFAULT_FINANCE_CONFIG,
  toPaise,
  paiseToRupees,
  BLOCKING_PENALTY_STATUSES,
} from '../modules/finance/finance.model';
import { ledgerValues } from '../shared/walletLedger';

jest.mock('../shared/database', () => ({ query: jest.fn(), getClient: jest.fn() }));

describe('parseFinanceConfig', () => {
  it('falls back to safe defaults (SHADOW, driver minimum off) when nothing is stored', () => {
    expect(parseFinanceConfig(undefined)).toEqual(DEFAULT_FINANCE_CONFIG);
    expect(DEFAULT_FINANCE_CONFIG.enforcement_mode).toBe('SHADOW');
    expect(DEFAULT_FINANCE_CONFIG.driver_min_balance_enabled).toBe(false);
  });

  it('keeps valid stored values', () => {
    const c = parseFinanceConfig({
      enforcement_mode: 'ENFORCE',
      driver_min_balance_enabled: true,
      driver_min_wallet_balance_paise: 15000,
      admin_review_enabled: false,
    });
    expect(c).toMatchObject({
      enforcement_mode: 'ENFORCE',
      driver_min_balance_enabled: true,
      driver_min_wallet_balance_paise: 15000,
      admin_review_enabled: false,
    });
  });

  it('drops invalid values instead of trusting them', () => {
    const c = parseFinanceConfig({
      enforcement_mode: 'BLOCK_EVERYONE',
      driver_min_balance_enabled: 'yes',
      driver_min_wallet_balance_paise: -5,
    });
    expect(c.enforcement_mode).toBe('SHADOW');
    expect(c.driver_min_balance_enabled).toBe(false);
    expect(c.driver_min_wallet_balance_paise).toBe(20000);
  });

  it('never requires a customer deposit, whatever is stored', () => {
    expect(parseFinanceConfig({ customer_topup_required: true }).customer_topup_required).toBe(
      false
    );
  });
});

describe('money helpers', () => {
  it('converts rupees to paise without float drift', () => {
    expect(toPaise('100.10')).toBe(10010);
    expect(toPaise(0.1 + 0.2)).toBe(30);
    expect(toPaise(null)).toBe(0);
    expect(paiseToRupees(47000)).toBe('470.00');
  });

  it('only approved or partly paid penalties block; review never does', () => {
    expect(BLOCKING_PENALTY_STATUSES).toEqual(['APPROVED', 'PARTIALLY_PAID']);
    expect(BLOCKING_PENALTY_STATUSES).not.toContain('PENDING_REVIEW');
  });
});

describe('ledgerValues', () => {
  it('uses the transaction type as source and COMPLETED status by default', () => {
    expect(ledgerValues(undefined, 'TOPUP')).toEqual([
      'TOPUP',
      null,
      null,
      null,
      null,
      'COMPLETED',
    ]);
  });

  it('passes ride, idempotency key, admin and metadata through', () => {
    expect(
      ledgerValues(
        { source: 'REFUND', rideId: 't1', idempotencyKey: 'k', adminId: 'a', metadata: { x: 1 } },
        'X'
      )
    ).toEqual(['REFUND', 't1', 'k', 'a', '{"x":1}', 'COMPLETED']);
  });
});
