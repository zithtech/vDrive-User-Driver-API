-- ============================================================================
-- Admin adjustments to a driver's MAIN (cash) wallet.
-- One row per admin credit/debit: who did it, why, and the balance before/after.
-- The money itself still lands in driver_wallets / driver_wallet_transactions.
-- Run BEFORE using "Add money" in the admin panel. Safe to run more than once.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS main_wallet_adjustments (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  driver_id         UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  adjustment_type   VARCHAR(10)   NOT NULL,                 -- CREDIT (add money) | DEBIT (take back)
  amount            NUMERIC(12,2) NOT NULL,
  reason_code       VARCHAR(40)   NOT NULL,                 -- COMPENSATION, REFUND, ... (see service)
  note              TEXT          NOT NULL,                 -- free text written by the admin
  balance_before    NUMERIC(12,2) NOT NULL,
  balance_after     NUMERIC(12,2) NOT NULL,
  admin_id          UUID,                                   -- admin_users.id (admin panel)
  idempotency_key   VARCHAR(128)  NOT NULL,
  reference_id      VARCHAR(64)   NOT NULL,                 -- also stored on driver_wallet_transactions.reference_id
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT main_wallet_adjustments_type_check CHECK (adjustment_type IN ('CREDIT', 'DEBIT')),
  CONSTRAINT main_wallet_adjustments_amount_check CHECK (amount > 0),
  CONSTRAINT main_wallet_adjustments_balance_check CHECK (balance_after >= 0)
);

-- A retried click (same key) can never move money twice.
CREATE UNIQUE INDEX IF NOT EXISTS uq_main_wallet_adjustments_idem ON main_wallet_adjustments (idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_main_wallet_adjustments_ref ON main_wallet_adjustments (reference_id);
CREATE INDEX IF NOT EXISTS idx_main_wallet_adjustments_driver ON main_wallet_adjustments (driver_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_main_wallet_adjustments_created ON main_wallet_adjustments (created_at DESC);
