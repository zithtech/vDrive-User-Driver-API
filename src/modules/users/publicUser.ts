/**
 * Columns of `users` that must never be sent to a client: password and reset token, the
 * plain login OTP, the wallet PIN hash and the push token.
 */
export const SECRET_USER_FIELDS = ['password', 'reset_token', 'reset_token_expiry', 'otp', 'wallet_pin', 'fcm_token'] as const;

/** A user row (or anything shaped like one) without its secret columns. */
export function publicUser<T>(row: T): T {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const copy: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const f of SECRET_USER_FIELDS) delete copy[f];
  return copy as T;
}

export const publicUsers = <T>(rows: T[] | null | undefined): T[] => (rows || []).map(publicUser);
