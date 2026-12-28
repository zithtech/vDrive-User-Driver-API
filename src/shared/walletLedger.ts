/**
 * Extra fields recorded on every user_/driver_wallet_transactions row
 * (columns added by migration 20261224000004_finance_core.sql).
 */
export interface LedgerOptions {
  /** What caused the movement, e.g. TOPUP, REFUND, PENALTY, ADMIN_ADJUSTMENT, TRIP_PAYMENT. */
  source?: string;
  /** trips.trip_id the movement belongs to, when there is one. */
  rideId?: string | null;
  /** Unique per logical movement: a retry with the same key is refused by the database. */
  idempotencyKey?: string | null;
  /** admin_users.id for admin-initiated movements. */
  adminId?: string | null;
  metadata?: Record<string, unknown> | null;
  /** Defaults to COMPLETED. */
  status?: 'COMPLETED' | 'PENDING';
}

/** Values for the ledger columns, in a fixed order: source, ride_id, idempotency_key, admin_id, metadata, status. */
export const ledgerValues = (opts: LedgerOptions | undefined, fallbackSource: string) => [
  opts?.source || fallbackSource,
  opts?.rideId || null,
  opts?.idempotencyKey || null,
  opts?.adminId || null,
  opts?.metadata ? JSON.stringify(opts.metadata) : null,
  opts?.status || 'COMPLETED',
];
