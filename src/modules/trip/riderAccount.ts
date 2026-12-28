import { query } from '../../shared/database';

/**
 * A rider an admin blocked, suspended or deactivated can't book, even with a session that is
 * still open (the app only re-checks the account at launch and when brought back to the front).
 * Codes match the session check's, so the app shows the same message.
 */
export async function assertCustomerAccountActive(userId: string) {
  const result = await query(`SELECT status::text AS status, notes FROM users WHERE id = $1`, [userId]);
  const row = result.rows[0];
  if (!row) throw { statusCode: 404, message: 'User not found' };
  const refusals: Record<string, { code: string; message: string }> = {
    suspended: { code: 'ACCOUNT_SUSPENDED', message: 'Your account has been suspended' },
    blocked: { code: 'ACCOUNT_BLOCKED', message: 'Your account has been blocked' },
    inactive: { code: 'ACCOUNT_DISABLED', message: 'Your account has been disabled' },
    deleted: { code: 'ACCOUNT_DISABLED', message: 'Your account has been disabled' },
  };
  const refusal = refusals[row.status];
  if (refusal) {
    throw {
      statusCode: 403,
      code: refusal.code,
      message: refusal.message,
      details: { status: row.status, notes: row.notes || 'No reason provided by admin' },
    };
  }
}
