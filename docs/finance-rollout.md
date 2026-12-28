# Finance rollout: cancellations, penalties, refunds, wallet minimum

This runbook covers getting the finance build from "merged" to "enforcing". It is
for whoever deploys the booking API, admin backend, admin web and the two apps.

## Rules the system enforces

- **Penalties are paid from the wallet only.** If the wallet is short, the person
  tops it up with the normal top-up, then taps **Pay from wallet**. There is no
  direct gateway payment of a penalty, and the customer wallet is never deducted
  automatically.
- **Refunds go only to wallets:** the customer wallet or the driver main wallet.
  Nothing is refunded through Razorpay.
- **The driver main (cash) wallet** (`driver_wallets`) holds the minimum balance
  and takes driver penalties and compensation. The 10x ride wallet is separate and
  keeps its own eligibility check.
- **After-arrival customer cancellations** credit the full fee to the driver's main
  wallet when the penalty is approved, before the customer pays. The driver keeps
  it even if the penalty is waived or reversed.
- **A penalty under review never blocks anyone.**

Enforcement is controlled by `system_config.finance_config.enforcement_mode`:

| Mode      | Cancellations recorded | Penalties / refunds created | Anyone blocked |
|-----------|------------------------|-----------------------------|----------------|
| `OFF`     | no                     | no                          | no             |
| `SHADOW`  | yes (fee calculated)   | no                          | no             |
| `ENFORCE` | yes                    | yes, money moves            | yes            |

The migration seeds `SHADOW`. Changes take effect within 30 seconds (config cache).

## 1. Before deploying

1. Back up the database.
2. Set `RAZORPAY_WEBHOOK_SECRET` in the booking API environment. Without it the
   webhook signature check is skipped.
3. Check that migration 0003 will pass. It stops if a Razorpay top-up was already
   credited twice:

   ```sql
   SELECT 'customer' AS wallet, reference_id, COUNT(*) FROM user_wallet_transactions
    WHERE transaction_type = 'WALLET_TOPUP' AND reference_id IS NOT NULL
    GROUP BY reference_id HAVING COUNT(*) > 1
   UNION ALL
   SELECT 'driver', reference_id, COUNT(*) FROM driver_wallet_transactions
    WHERE transaction_type = 'TOPUP' AND reference_id IS NOT NULL
    GROUP BY reference_id HAVING COUNT(*) > 1;
   ```

   Any rows need a manual review and an admin reversal first.

## 2. Deploy, in this order

1. **Migrations** (both are safe to re-run):

   ```sh
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f src/database/migrations/20261224000003_wallet_topup_unique_reference.sql
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f src/database/migrations/20261224000004_finance_core.sql
   ```

   They must run before the new API starts: the wallet ledger writes need the new
   columns.
2. **Booking API** (vDrive-User-Driver-API).
3. **Admin backend** (vdrive-admin-BE). Then add the finance permissions:

   ```sh
   npx ts-node src/scripts/seed-permissions.ts
   ```

   The admin role gets `finance.read`, `finance.update` and `finance.manage`.
   `finance.configure` (mode, minimum balance, policy) is super admin only.

   **Caution:** this script also *removes* every system-role permission that is not
   in the code defaults. On the shared `vdrive` database (24 Dec 2026) it would have
   removed 9 super_admin permissions (users, settings, audit), so there the finance
   permissions were added directly instead, with nothing removed:

   ```sql
   INSERT INTO permissions (module, action, description) VALUES
     ('finance', 'update', 'Approve or reject cancellation penalties; reject refunds'),
     ('finance', 'manage', 'Waive or reverse penalties; create and approve wallet refunds'),
     ('finance', 'configure', 'Change finance mode, driver minimum balance and cancellation policy')
   ON CONFLICT (module, action) DO NOTHING;
   INSERT INTO role_permissions (role_id, permission_id)
   SELECT ro.id, p.id FROM roles ro JOIN permissions p ON p.module = 'finance'
    WHERE (ro.name = 'super_admin')
       OR (ro.name = 'admin' AND p.action IN ('read', 'update', 'manage'))
   ON CONFLICT (role_id, permission_id) DO NOTHING;
   ```

   Check the script's effect on other environments the same way before running it.
4. **Admin web** (vDrive-admin-FE): Plans & Coupons → Finance.
5. **Customer and driver apps.** Release them before switching to `ENFORCE`:
   - **Old driver apps:** they send a main-wallet block to the ride-wallet
     recharge screen.
   - **Old customer apps:** they only show the booking error text, with no
     "Pay from wallet" screen.

## 3. Shadow period (recommended: 2 weeks)

Nothing is charged. Each day:

- **Finance → Cancellations:** check each cancellation's stage, reason and the fee
  it would have charged. Look for fees that seem wrong, for example a reason that
  should be penalty-free.
- **Finance → Audit → Check balances:** run the reconciliation. The first run is
  the baseline.
  - Any `wallet_vs_ledger` rows are wallets whose balance already differed from
    their transaction history before this build. Explain or correct each one
    (for a driver, with a main-wallet admin adjustment), so that new mismatches
    stand out later.
- **Tune the policy** in Finance → Settings: amounts, free window, penalty-free
  and review-required reasons. Each save publishes a new version, and past
  cancellations keep the version they were charged under.

## 4. Switch on

In Finance → Settings (super admin; a reason is required and audited):

1. **Admin review:** decide on `admin_review_enabled`.
   - On: refunds for cancelled paid trips wait in Refunds for approval.
   - Off: they are credited at once.
2. **Driver minimum balance:** set `driver_min_wallet_balance_paise` and turn on
   `driver_min_balance_enabled`. Drivers below it can't go online or accept rides
   until they top up their main wallet.
3. **Enforcement:** set `enforcement_mode` to `ENFORCE`.

The first day after switching on:

- Watch Finance → Review for penalties waiting for a decision.
- Spot-check one customer cancellation after arrival: the customer owes the fee,
  and the driver's main wallet received it.
- Spot-check one driver cancellation: the main wallet is debited, and any
  shortfall stays owed.

## 5. Monitoring

- **Nightly reconciliation** runs at 03:00 server time. It takes a Redis lock, so
  it runs once across instances.
  - It is read-only. It checks that:
    - each wallet equals the sum of its ledger;
    - every ledger row's before/after equals its amount;
    - each penalty's amount owed equals its amount minus payments and waivers;
    - each blocked flag matches the person's unpaid penalties;
    - each credited refund has exactly one wallet credit.
  - When something is wrong:
    - It logs `[finance-reconciliation]` at error level, one line per issue.
    - It emits the admin event `FINANCE_RECONCILIATION_MISMATCH`.
  - Run it on demand from Finance → Audit → Check balances, or with
    `GET /api/admin/finance/reconciliation`.
- **Every admin money action** is in Finance → Audit, with the admin, the reason,
  and before/after values.

## 6. Rollback

- **Stop charging and unblock everyone:** set `enforcement_mode` to `SHADOW`.
  - Eligibility only blocks in `ENFORCE`, so customers can book and drivers can
    take rides again within 30 seconds.
  - Existing penalties and refunds are kept, and come back into force if you
    return to `ENFORCE`.
- **Stop recording too:** `OFF`.
- **Don't delete finance rows.** The ledgers and settlements are append-only
  (database triggers refuse changes). Correct a mistake with waive, reverse or an
  admin adjustment, each of which leaves an audit row.

## 7. Tests

`npm test` in the booking API includes `src/__tests__/financeScenarios.test.ts`.
It runs the finance migrations and the real services against an in-process
Postgres (PGlite), with no database server needed. It covers:

- booking with a ₹0 wallet;
- after-arrival penalties and driver credit;
- "top up, then pay from wallet";
- double-tap idempotency;
- review, approve, waive and reverse;
- the driver minimum balance;
- wallet-only refunds;
- policy versions;
- `SHADOW` mode;
- reconciliation.

The script runs jest with `--experimental-vm-modules`, which PGlite needs.
