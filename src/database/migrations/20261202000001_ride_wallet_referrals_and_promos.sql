-- ============================================================================
-- T2Drive: Ride Wallet Referral Rewards & Promo Bonus Support
-- Extends Ride-Value Wallet ledger sources without disturbing legacy driver_wallets.
-- ============================================================================

-- 1. Allow REFERRAL_REWARD and PROMO_BONUS as immutable ride wallet ledger sources
ALTER TABLE ride_wallet_transactions
    DROP CONSTRAINT IF EXISTS ride_wallet_transactions_source_check;

ALTER TABLE ride_wallet_transactions
    ADD CONSTRAINT ride_wallet_transactions_source_check
    CHECK (source IN ('RECHARGE', 'COMPLETED_RIDE', 'ADMIN_ADJUSTMENT', 'REFERRAL_REWARD', 'PROMO_BONUS'));

-- 2. Track promo bonus metadata on ride_recharge_payments (keeping actual payment separate)
ALTER TABLE ride_recharge_payments
    ADD COLUMN IF NOT EXISTS applied_promo_id INTEGER REFERENCES promos(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS promo_code VARCHAR(100),
    ADD COLUMN IF NOT EXISTS bonus_ride_value NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (bonus_ride_value >= 0);

-- 3. Link promo_usage to ride_recharge_payments cleanly
ALTER TABLE promo_usage
    ADD COLUMN IF NOT EXISTS ride_recharge_payment_id UUID REFERENCES ride_recharge_payments(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uniq_promo_usage_per_ride_recharge
    ON promo_usage (promo_id, ride_recharge_payment_id)
    WHERE ride_recharge_payment_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uniq_ride_wallet_promo_per_payment
    ON ride_wallet_transactions (recharge_payment_id)
    WHERE recharge_payment_id IS NOT NULL AND source = 'PROMO_BONUS' AND status = 'COMPLETED';
