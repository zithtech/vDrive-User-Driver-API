-- ============================================================================
-- Phase 1: finance core (cancellations, penalties, refunds, payments, audit).
--
-- Decisions this schema follows:
--   * The driver MAIN (cash) wallet (driver_wallets) holds the minimum balance and
--     takes penalty deductions. The 10x ride wallet is unchanged.
--   * Customer refunds are credited to the customer wallet (user_wallets) by default.
--   * When a customer cancels after the driver has arrived, the FULL fee is credited to
--     that driver's main wallet automatically as soon as the penalty is approved, even
--     before the customer pays (T2Drive carries the unpaid risk). The driver keeps it
--     even if the penalty is later waived, rejected or reversed.
--   * Fees come from a global, versioned cancellation policy.
--   * A customer penalty is never taken from the wallet automatically.
--
-- Rules for every new table:
--   * Money is integer paise (BIGINT). Existing wallets stay NUMERIC(12,2) rupees.
--   * Party ids (users / drivers) have NO foreign key, so financial records survive
--     account deletion (driver deletion cascades to its wallet ledger today).
--   * Ledger-style tables are append-only: a trigger refuses UPDATE and DELETE.
--
-- Nothing here changes app behaviour: finance_config starts in SHADOW mode with the
-- driver minimum balance disabled. Safe to run more than once.
-- ============================================================================

-- gen_random_uuid() is built in (PostgreSQL 13+), as existing wallet tables already use.

-- ---------------------------------------------------------------------------
-- Append-only guard shared by ledger tables
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION finance_refuse_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed (write a reversal row instead)', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- 1. Wallet ledgers: richer rows for every credit and debit
-- ---------------------------------------------------------------------------
-- New transaction_type values used from Phase 2 on (column stays VARCHAR):
--   customer: REFUND_CREDIT, PENALTY_PAYMENT
--   driver:   PENALTY_DEDUCTION, PENALTY_REVERSAL, CANCELLATION_COMPENSATION
--   existing: WALLET_TOPUP / TOPUP (top-ups stay a separate type from refunds)
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_wallet_transactions', 'driver_wallet_transactions'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS source VARCHAR(40)', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS ride_id UUID', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS balance_before NUMERIC(12,2)', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS balance_after NUMERIC(12,2)', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT ''COMPLETED''', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128)', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS admin_id UUID', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS metadata JSONB', t);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_wallet_txn_idem
  ON user_wallet_transactions (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_driver_wallet_txn_idem
  ON driver_wallet_transactions (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_user_wallet_txn_ride ON user_wallet_transactions (ride_id) WHERE ride_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_driver_wallet_txn_ride ON driver_wallet_transactions (ride_id) WHERE ride_id IS NOT NULL;

-- Ledger rows are never edited. DELETE stays allowed only because deleting a
-- driver/user account cascades to these rows today.
DROP TRIGGER IF EXISTS trg_user_wallet_txn_no_update ON user_wallet_transactions;
CREATE TRIGGER trg_user_wallet_txn_no_update BEFORE UPDATE ON user_wallet_transactions
  FOR EACH ROW EXECUTE FUNCTION finance_refuse_change();
DROP TRIGGER IF EXISTS trg_driver_wallet_txn_no_update ON driver_wallet_transactions;
CREATE TRIGGER trg_driver_wallet_txn_no_update BEFORE UPDATE ON driver_wallet_transactions
  FOR EACH ROW EXECUTE FUNCTION finance_refuse_change();

-- A wallet balance never goes negative to record a penalty.
-- Added NOT VALID, then validated only if no row breaks it (else left for review).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_wallets_balance_nonneg') THEN
    ALTER TABLE user_wallets ADD CONSTRAINT user_wallets_balance_nonneg CHECK (balance >= 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'driver_wallets_balance_nonneg') THEN
    ALTER TABLE driver_wallets ADD CONSTRAINT driver_wallets_balance_nonneg CHECK (balance >= 0) NOT VALID;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM user_wallets WHERE balance < 0) THEN
    ALTER TABLE user_wallets VALIDATE CONSTRAINT user_wallets_balance_nonneg;
  ELSE
    RAISE NOTICE 'user_wallets has negative balances: constraint left NOT VALID, review those rows';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM driver_wallets WHERE balance < 0) THEN
    ALTER TABLE driver_wallets VALIDATE CONSTRAINT driver_wallets_balance_nonneg;
  ELSE
    RAISE NOTICE 'driver_wallets has negative balances: constraint left NOT VALID, review those rows';
  END IF;
END $$;

-- Fast "blocked by an unpaid approved penalty" flag, kept in step with `penalties`
-- inside the same transaction. Lets dispatch SQL skip blocked drivers cheaply.
ALTER TABLE users   ADD COLUMN IF NOT EXISTS has_unpaid_penalty BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS has_unpaid_penalty BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_drivers_unpaid_penalty ON drivers (id) WHERE has_unpaid_penalty;

-- ---------------------------------------------------------------------------
-- 2. Cancellation policies (versioned: a saved change is a new row)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS cancellation_policies (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version         INTEGER     NOT NULL,
  rules           JSONB       NOT NULL,
  is_active       BOOLEAN     NOT NULL DEFAULT FALSE,
  effective_from  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  change_note     TEXT,
  created_by      UUID,                       -- admin_users.id
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cancellation_policies_version_uq UNIQUE (version)
);
-- Exactly one active policy at a time.
CREATE UNIQUE INDEX IF NOT EXISTS uq_cancellation_policies_active
  ON cancellation_policies (is_active) WHERE is_active;

-- Rules may only change by inserting a new version; is_active may be flipped.
CREATE OR REPLACE FUNCTION cancellation_policies_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'cancellation_policies rows are kept forever (cancellations refer to them)';
  END IF;
  IF NEW.rules IS DISTINCT FROM OLD.rules OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.effective_from IS DISTINCT FROM OLD.effective_from THEN
    RAISE EXCEPTION 'cancellation policy v% cannot be edited: save a new version', OLD.version;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_cancellation_policies_guard ON cancellation_policies;
CREATE TRIGGER trg_cancellation_policies_guard BEFORE UPDATE OR DELETE ON cancellation_policies
  FOR EACH ROW EXECUTE FUNCTION cancellation_policies_guard();

-- Version 1. Amounts and reason lists are EXAMPLES from the business spec, to be
-- set by Admin. Nothing is charged while finance_config.enforcement_mode = SHADOW.
INSERT INTO cancellation_policies (version, rules, is_active, change_note)
SELECT 1, $json$
{
  "customer": {
    "free_window_seconds": 120,
    "fees_paise": { "BEFORE_ACCEPT": 0, "AFTER_ACCEPT": 2000, "AFTER_ARRIVAL": 7000 },
    "mid_trip": "REVIEW"
  },
  "driver": {
    "fees_paise": { "BEFORE_ACCEPT": 0, "AFTER_ACCEPT": 5000, "AFTER_ARRIVAL": 5000 },
    "mid_trip": "REVIEW"
  },
  "driver_compensation": {
    "enabled": true,
    "percent": 100,
    "stages": ["AFTER_ARRIVAL"],
    "credit_timing": "ON_APPROVAL",
    "keep_on_waiver": true
  },
  "penalty_free_reasons": {
    "customer": ["DRIVER_TOO_FAR", "TAKING_TOO_LONG", "WAIT_TIME_TOO_LONG", "VEHICLE_MISMATCH",
                 "VEHICLE_CONDITION", "UNSAFE_DRIVING", "DRIVER_BEHAVIOR", "WRONG_ROUTE"],
    "driver":   ["RIDER_NOT_RESPONDING", "RIDER_ASKED_TO_CANCEL", "NO_SHOW"]
  },
  "review_required_reasons": {
    "customer": ["PERSONAL_EMERGENCY", "FEELING_UNWELL", "PAYMENT_ISSUE", "TECHNICAL_ISSUE"],
    "driver":   ["ACCIDENT", "CAR_BREAKDOWN", "VEHICLE_PROBLEM", "PERSONAL_EMERGENCY", "TECHNICAL_ISSUE"]
  },
  "auto_approve": true
}
$json$::jsonb, TRUE, 'Initial example policy (Phase 1 seed)'
WHERE NOT EXISTS (SELECT 1 FROM cancellation_policies);

-- Global finance switches (one row in system_config).
INSERT INTO system_config (key, value, description)
VALUES (
  'finance_config',
  $json$
  {
    "enforcement_mode": "SHADOW",
    "driver_min_balance_enabled": false,
    "driver_min_wallet_balance_paise": 20000,
    "customer_topup_required": false,
    "admin_review_enabled": true
  }
  $json$::jsonb,
  'Cancellation, penalty and wallet rules. enforcement_mode: OFF | SHADOW (record only) | ENFORCE (block and charge).'
)
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 3. Cancellations: one row per cancellation event that the policy evaluated
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ride_cancellations (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id             UUID        NOT NULL REFERENCES trips(trip_id),
  user_id             UUID,
  driver_id           UUID,
  cancelled_by        VARCHAR(10) NOT NULL,   -- USER | DRIVER | ADMIN | SYSTEM
  cancel_reason       VARCHAR(40),
  stage               VARCHAR(20) NOT NULL,
  trip_cancelled      BOOLEAN     NOT NULL DEFAULT TRUE,  -- FALSE when a driver cancel re-dispatched the trip
  policy_id           UUID        NOT NULL REFERENCES cancellation_policies(id),
  policy_version      INTEGER     NOT NULL,
  fee_party           VARCHAR(10) NOT NULL DEFAULT 'NONE',
  computed_fee_paise  BIGINT      NOT NULL DEFAULT 0,
  decision            VARCHAR(20) NOT NULL,
  enforcement_mode    VARCHAR(10) NOT NULL,   -- mode in force when evaluated
  evaluation          JSONB,                  -- why: matched rule, free window, reason class
  idempotency_key     VARCHAR(128) NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ride_cancellations_by_chk       CHECK (cancelled_by IN ('USER', 'DRIVER', 'ADMIN', 'SYSTEM')),
  CONSTRAINT ride_cancellations_stage_chk    CHECK (stage IN ('BEFORE_ACCEPT', 'AFTER_ACCEPT', 'AFTER_ARRIVAL', 'MID_TRIP')),
  CONSTRAINT ride_cancellations_party_chk    CHECK (fee_party IN ('NONE', 'CUSTOMER', 'DRIVER')),
  CONSTRAINT ride_cancellations_fee_chk      CHECK (computed_fee_paise >= 0),
  CONSTRAINT ride_cancellations_decision_chk CHECK (decision IN ('NO_FEE', 'AUTO_APPROVED', 'NEEDS_REVIEW')),
  CONSTRAINT ride_cancellations_mode_chk     CHECK (enforcement_mode IN ('OFF', 'SHADOW', 'ENFORCE'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ride_cancellations_idem ON ride_cancellations (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_ride_cancellations_trip ON ride_cancellations (trip_id);
CREATE INDEX IF NOT EXISTS idx_ride_cancellations_created ON ride_cancellations (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ride_cancellations_review ON ride_cancellations (created_at) WHERE decision = 'NEEDS_REVIEW';

DROP TRIGGER IF EXISTS trg_ride_cancellations_append_only ON ride_cancellations;
CREATE TRIGGER trg_ride_cancellations_append_only BEFORE UPDATE OR DELETE ON ride_cancellations
  FOR EACH ROW EXECUTE FUNCTION finance_refuse_change();

-- ---------------------------------------------------------------------------
-- 4. Penalties and their settlements (the outstanding penalty account)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS penalties (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cancellation_id         UUID        NOT NULL REFERENCES ride_cancellations(id),
  trip_id                 UUID        NOT NULL,
  party_type              VARCHAR(10) NOT NULL,      -- CUSTOMER | DRIVER
  party_id                UUID        NOT NULL,      -- users.id or drivers.id (no FK, see header)
  amount_paise            BIGINT      NOT NULL,
  outstanding_paise       BIGINT      NOT NULL,
  status                  VARCHAR(20) NOT NULL,
  reason                  TEXT,
  policy_version          INTEGER     NOT NULL,
  reviewed_by             UUID,                      -- admin_users.id
  reviewed_at             TIMESTAMPTZ,
  review_note             TEXT,
  -- Driver compensation (customer penalties only): credited to the driver's main wallet
  -- when the penalty is approved (policy driver_compensation.credit_timing = ON_APPROVAL).
  compensation_driver_id  UUID,
  compensation_paise      BIGINT      NOT NULL DEFAULT 0,
  compensation_status     VARCHAR(20) NOT NULL DEFAULT 'NONE',
  compensation_reference  VARCHAR(128),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT penalties_party_chk        CHECK (party_type IN ('CUSTOMER', 'DRIVER')),
  CONSTRAINT penalties_amount_chk       CHECK (amount_paise > 0),
  CONSTRAINT penalties_outstanding_chk  CHECK (outstanding_paise >= 0 AND outstanding_paise <= amount_paise),
  CONSTRAINT penalties_status_chk       CHECK (status IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'WAIVED',
                                                          'PARTIALLY_PAID', 'PAID', 'REVERSED')),
  CONSTRAINT penalties_comp_status_chk  CHECK (compensation_status IN ('NONE', 'PENDING', 'CREDITED', 'CANCELLED')),
  CONSTRAINT penalties_comp_amount_chk  CHECK (compensation_paise >= 0 AND compensation_paise <= amount_paise),
  CONSTRAINT penalties_comp_party_chk   CHECK (compensation_paise = 0 OR party_type = 'CUSTOMER'),
  CONSTRAINT penalties_once_per_party   UNIQUE (cancellation_id, party_type)
);
CREATE INDEX IF NOT EXISTS idx_penalties_party ON penalties (party_type, party_id);
CREATE INDEX IF NOT EXISTS idx_penalties_unpaid ON penalties (party_type, party_id)
  WHERE status IN ('APPROVED', 'PARTIALLY_PAID');
CREATE INDEX IF NOT EXISTS idx_penalties_review ON penalties (created_at) WHERE status = 'PENDING_REVIEW';

-- Each wallet payment, waiver or reversal applied to a penalty (penalties are paid from the wallet only).
-- amount_paise > 0 reduces what is owed; a REVERSAL row is negative and adds it back.
CREATE TABLE IF NOT EXISTS penalty_settlements (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  penalty_id         UUID        NOT NULL REFERENCES penalties(id),
  source             VARCHAR(20) NOT NULL,
  amount_paise       BIGINT      NOT NULL,
  wallet_txn_id      UUID,                 -- user_/driver_wallet_transactions.id
  admin_id           UUID,
  note               TEXT,
  idempotency_key    VARCHAR(128) NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT penalty_settlements_source_chk CHECK (source IN ('WALLET', 'WAIVER', 'REVERSAL')),
  CONSTRAINT penalty_settlements_sign_chk   CHECK (
    (source = 'REVERSAL' AND amount_paise < 0) OR (source <> 'REVERSAL' AND amount_paise > 0)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_penalty_settlements_idem ON penalty_settlements (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_penalty_settlements_penalty ON penalty_settlements (penalty_id);

DROP TRIGGER IF EXISTS trg_penalty_settlements_append_only ON penalty_settlements;
CREATE TRIGGER trg_penalty_settlements_append_only BEFORE UPDATE OR DELETE ON penalty_settlements
  FOR EACH ROW EXECUTE FUNCTION finance_refuse_change();

-- ---------------------------------------------------------------------------
-- 5. Refunds: always credited to the person's wallet (customer or driver main wallet).
--    Nothing is refunded through the payment gateway.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS refunds (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  party_type          VARCHAR(10) NOT NULL,  -- CUSTOMER | DRIVER
  party_id            UUID        NOT NULL,  -- users.id / drivers.id (no FK: history outlives the account)
  trip_id             UUID,
  cancellation_id     UUID REFERENCES ride_cancellations(id),
  paid_paise          BIGINT      NOT NULL,
  charge_paise        BIGINT      NOT NULL DEFAULT 0,
  refund_paise        BIGINT      NOT NULL,
  reason              TEXT,
  status              VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  wallet_txn_id       UUID,                  -- the wallet credit
  approved_by         UUID,
  approved_at         TIMESTAMPTZ,
  failure_reason      TEXT,
  idempotency_key     VARCHAR(128) NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT refunds_party_chk   CHECK (party_type IN ('CUSTOMER', 'DRIVER')),
  CONSTRAINT refunds_amounts_chk CHECK (paid_paise > 0 AND charge_paise >= 0 AND refund_paise > 0
                                        AND refund_paise = paid_paise - charge_paise),
  CONSTRAINT refunds_status_chk  CHECK (status IN ('PENDING', 'APPROVED', 'CREDITED', 'FAILED', 'REJECTED'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_refunds_idem ON refunds (idempotency_key);
-- At most one live refund per trip and person: a refund is never credited twice.
CREATE UNIQUE INDEX IF NOT EXISTS uq_refunds_active_trip ON refunds (trip_id, party_type, party_id)
  WHERE trip_id IS NOT NULL AND status NOT IN ('FAILED', 'REJECTED');
CREATE INDEX IF NOT EXISTS idx_refunds_party ON refunds (party_type, party_id);
CREATE INDEX IF NOT EXISTS idx_refunds_status ON refunds (status, created_at);

-- Who and how much never change after creation; only PENDING moves on, and a
-- CREDITED or REJECTED refund is final. Refund rows are never deleted.
CREATE OR REPLACE FUNCTION refunds_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'refunds are kept forever';
  END IF;
  IF NEW.party_type IS DISTINCT FROM OLD.party_type OR NEW.party_id IS DISTINCT FROM OLD.party_id
     OR NEW.trip_id IS DISTINCT FROM OLD.trip_id OR NEW.paid_paise IS DISTINCT FROM OLD.paid_paise
     OR NEW.charge_paise IS DISTINCT FROM OLD.charge_paise OR NEW.refund_paise IS DISTINCT FROM OLD.refund_paise
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key THEN
    RAISE EXCEPTION 'refund % cannot be edited: reject it and create a new one', OLD.id;
  END IF;
  IF OLD.status IN ('CREDITED', 'REJECTED') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'refund % is already %', OLD.id, OLD.status;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_refunds_guard ON refunds;
CREATE TRIGGER trg_refunds_guard BEFORE UPDATE OR DELETE ON refunds
  FOR EACH ROW EXECUTE FUNCTION refunds_guard();

-- ---------------------------------------------------------------------------
-- 6. Admin audit log (every admin money action)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id      UUID,                      -- admin_users.id (NULL = system job)
  action        VARCHAR(60)  NOT NULL,     -- e.g. PENALTY_WAIVED, REFUND_APPROVED, POLICY_PUBLISHED
  entity_type   VARCHAR(40)  NOT NULL,     -- penalty | refund | wallet | policy | config
  entity_id     VARCHAR(64),
  before_state  JSONB,
  after_state   JSONB,
  reason        TEXT,
  ip_address    INET,
  user_agent    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_entity ON admin_audit_logs (entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_admin ON admin_audit_logs (admin_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_logs (created_at DESC);

DROP TRIGGER IF EXISTS trg_admin_audit_append_only ON admin_audit_logs;
CREATE TRIGGER trg_admin_audit_append_only BEFORE UPDATE OR DELETE ON admin_audit_logs
  FOR EACH ROW EXECUTE FUNCTION finance_refuse_change();
