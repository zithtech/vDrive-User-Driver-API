-- ============================================================================
-- T2Drive: Separate Recharge-Based 10x Ride-Value Wallet System
-- Preserves legacy driver_wallets / driver_wallet_transactions / drivers.wallet_balance
-- and keeps legacy subscription tables read-only for historical records.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- 1. Admin-configurable Recharge Plans (1:10 Ride-Value model)
CREATE TABLE IF NOT EXISTS ride_recharge_plans (
    id SERIAL PRIMARY KEY,
    plan_name VARCHAR(100) NOT NULL,
    description TEXT,
    recharge_amount NUMERIC(12, 2) NOT NULL CHECK (recharge_amount > 0),
    ride_value NUMERIC(12, 2) NOT NULL CHECK (ride_value > 0),
    conversion_multiplier NUMERIC(8, 2) NOT NULL DEFAULT 10.00 CHECK (conversion_multiplier > 0),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    display_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ride_recharge_plans_active_order
    ON ride_recharge_plans (is_active, display_order, recharge_amount);

-- Seed default 1:10 recharge plans idempotently when table has no plans yet
INSERT INTO ride_recharge_plans (plan_name, description, recharge_amount, ride_value, conversion_multiplier, is_active, display_order)
SELECT v.plan_name, v.description, v.recharge_amount, v.ride_value, v.conversion_multiplier, TRUE, v.display_order
FROM (
    VALUES
        ('₹50 Recharge', 'Pay ₹50 and receive ₹500 usable ride value (10x benefit, never expires)', 50.00, 500.00, 10.00, 1),
        ('₹100 Recharge', 'Pay ₹100 and receive ₹1,000 usable ride value (10x benefit, never expires)', 100.00, 1000.00, 10.00, 2),
        ('₹200 Recharge', 'Pay ₹200 and receive ₹2,000 usable ride value (10x benefit, never expires)', 200.00, 2000.00, 10.00, 3),
        ('₹500 Recharge', 'Pay ₹500 and receive ₹5,000 usable ride value (10x benefit, never expires)', 500.00, 5000.00, 10.00, 4),
        ('₹1,000 Recharge', 'Pay ₹1,000 and receive ₹10,000 usable ride value (10x benefit, never expires)', 1000.00, 10000.00, 10.00, 5)
) AS v(plan_name, description, recharge_amount, ride_value, conversion_multiplier, display_order)
WHERE NOT EXISTS (SELECT 1 FROM ride_recharge_plans);

-- 2. Dedicated Driver Ride Wallet (non-expiring ride-value entitlement, strictly >= 0)
CREATE TABLE IF NOT EXISTS driver_ride_wallets (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    driver_id UUID NOT NULL UNIQUE REFERENCES drivers(id) ON DELETE CASCADE,
    available_balance NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (available_balance >= 0),
    total_credited NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (total_credited >= 0),
    total_deducted NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (total_deducted >= 0),
    last_recharge_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_driver_ride_wallets_driver_id
    ON driver_ride_wallets (driver_id);

-- 3. Recharge Payments (actual cash/UPI/card payment collected via Razorpay, separate from 10x credit)
CREATE TABLE IF NOT EXISTS ride_recharge_payments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
    recharge_plan_id INTEGER NOT NULL REFERENCES ride_recharge_plans(id),
    actual_payment_amount NUMERIC(12, 2) NOT NULL CHECK (actual_payment_amount > 0),
    ride_value NUMERIC(12, 2) NOT NULL CHECK (ride_value > 0),
    conversion_multiplier NUMERIC(8, 2) NOT NULL DEFAULT 10.00 CHECK (conversion_multiplier > 0),
    currency VARCHAR(10) NOT NULL DEFAULT 'INR',
    payment_gateway VARCHAR(50) NOT NULL DEFAULT 'RAZORPAY',
    gateway_order_id VARCHAR(128) NOT NULL UNIQUE,
    gateway_payment_id VARCHAR(128) UNIQUE,
    gateway_signature VARCHAR(255),
    gateway_signature_verified BOOLEAN NOT NULL DEFAULT FALSE,
    payment_status VARCHAR(32) NOT NULL DEFAULT 'CREATED'
        CHECK (payment_status IN ('CREATED', 'PENDING', 'PAID', 'FAILED', 'CANCELLED')),
    wallet_credit_status VARCHAR(32) NOT NULL DEFAULT 'PENDING'
        CHECK (wallet_credit_status IN ('PENDING', 'CREDITED', 'FAILED')),
    idempotency_key VARCHAR(128) UNIQUE,
    failure_reason TEXT,
    gateway_payload JSONB,
    credited_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ride_recharge_payments_driver_created
    ON ride_recharge_payments (driver_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ride_recharge_payments_status
    ON ride_recharge_payments (payment_status, wallet_credit_status);

-- 4. Immutable Ride Wallet Ledger Transactions
CREATE TABLE IF NOT EXISTS ride_wallet_transactions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
    wallet_id UUID NOT NULL REFERENCES driver_ride_wallets(id) ON DELETE CASCADE,
    transaction_reference VARCHAR(128) NOT NULL UNIQUE,
    transaction_type VARCHAR(20) NOT NULL CHECK (transaction_type IN ('CREDIT', 'DEBIT', 'ADJUSTMENT')),
    source VARCHAR(32) NOT NULL CHECK (source IN ('RECHARGE', 'COMPLETED_RIDE', 'ADMIN_ADJUSTMENT')),
    amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
    actual_payment_amount NUMERIC(12, 2),
    balance_before NUMERIC(12, 2) NOT NULL CHECK (balance_before >= 0),
    balance_after NUMERIC(12, 2) NOT NULL CHECK (balance_after >= 0),
    payment_reference VARCHAR(128),
    recharge_payment_id UUID REFERENCES ride_recharge_payments(id),
    ride_id UUID REFERENCES trips(trip_id),
    status VARCHAR(24) NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('PENDING', 'COMPLETED', 'FAILED')),
    description TEXT NOT NULL,
    idempotency_key VARCHAR(128) UNIQUE,
    metadata JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ride_wallet_txn_driver_created
    ON ride_wallet_transactions (driver_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ride_wallet_txn_wallet_id
    ON ride_wallet_transactions (wallet_id);

-- Enforce at database level that a recharge payment can credit at most once
CREATE UNIQUE INDEX IF NOT EXISTS uniq_ride_wallet_credit_per_payment
    ON ride_wallet_transactions (recharge_payment_id)
    WHERE recharge_payment_id IS NOT NULL AND source = 'RECHARGE' AND status = 'COMPLETED';

-- Enforce at database level that a completed ride can deduct at most once
CREATE UNIQUE INDEX IF NOT EXISTS uniq_ride_wallet_debit_per_ride
    ON ride_wallet_transactions (ride_id)
    WHERE ride_id IS NOT NULL AND source = 'COMPLETED_RIDE' AND status = 'COMPLETED';

-- 5. Razorpay Webhook Idempotency Log for Ride Wallet
CREATE TABLE IF NOT EXISTS ride_wallet_webhook_events (
    id SERIAL PRIMARY KEY,
    razorpay_event_id VARCHAR(128) NOT NULL UNIQUE,
    event_type VARCHAR(64) NOT NULL,
    gateway_order_id VARCHAR(128),
    gateway_payment_id VARCHAR(128),
    payload JSONB,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Backend-Configurable Ride Wallet Settings in system_config
INSERT INTO system_config (key, value, description)
VALUES (
    'ride_wallet_config',
    '{"low_balance_threshold": 100, "min_required_balance": 1, "default_conversion_multiplier": 10, "deduction_mode": "PERCENTAGE", "commission_percentage": 10, "flat_ride_charge": 0, "min_ride_charge": 0, "max_ride_charge": null, "use_trip_platform_fee": false}'::jsonb,
    'Configuration for T2Drive 10x recharge-based ride-value wallet thresholds and post-ride deduction formula'
)
ON CONFLICT (key) DO NOTHING;

-- 7. Initialize empty 0.00 Ride Wallets for existing drivers (do NOT convert old wallet or old subscriptions)
INSERT INTO driver_ride_wallets (driver_id, available_balance, total_credited, total_deducted)
SELECT id, 0.00, 0.00, 0.00
FROM drivers
ON CONFLICT (driver_id) DO NOTHING;
