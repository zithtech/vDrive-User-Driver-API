-- ============================================================================
-- Phase 0 wallet hardening: a Razorpay top-up order can credit a cash wallet only once.
--
-- The top-up verify endpoints used to check for an existing row with a SELECT and
-- then insert, so two fast retries could both pass the check and credit twice.
-- These partial unique indexes make the database refuse the second credit; the
-- endpoints treat that refusal (unique_violation) as "already processed".
--
-- Safe to run more than once. Stops with a clear error if duplicates already exist,
-- because those need a manual review (and possible reversal) first.
-- ============================================================================

DO $$
DECLARE
  user_dups   INTEGER;
  driver_dups INTEGER;
BEGIN
  SELECT COUNT(*) INTO user_dups FROM (
    SELECT reference_id FROM user_wallet_transactions
    WHERE transaction_type = 'WALLET_TOPUP' AND reference_id IS NOT NULL
    GROUP BY reference_id HAVING COUNT(*) > 1
  ) d;

  SELECT COUNT(*) INTO driver_dups FROM (
    SELECT reference_id FROM driver_wallet_transactions
    WHERE transaction_type = 'TOPUP' AND reference_id IS NOT NULL
    GROUP BY reference_id HAVING COUNT(*) > 1
  ) d;

  IF user_dups > 0 OR driver_dups > 0 THEN
    RAISE EXCEPTION
      'Duplicate top-up credits found (customer orders: %, driver orders: %). Review and reverse them before running this migration.',
      user_dups, driver_dups;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_wallet_txn_topup_ref
  ON user_wallet_transactions (reference_id)
  WHERE transaction_type = 'WALLET_TOPUP' AND reference_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_driver_wallet_txn_topup_ref
  ON driver_wallet_transactions (reference_id)
  WHERE transaction_type = 'TOPUP' AND reference_id IS NOT NULL;
