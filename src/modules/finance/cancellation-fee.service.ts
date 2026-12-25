import { getClient } from '../../shared/database';
import { logger } from '../../shared/logger';
import { evaluateCancellation } from './cancellation-policy.engine';
import { FinanceConfigService } from './finance-config.service';
import { CancelledBy } from './finance.model';
import { PenaltyService } from './penalty.service';
import { RefundService } from './refund.service';

export interface RecordCancellationInput {
  tripId: string;
  userId?: string | null;
  driverId?: string | null;
  /** trips.trip_status before the cancel. */
  previousStatus: string;
  cancelledBy: CancelledBy;
  cancelReason?: string | null;
  /** trips.assigned_at */
  acceptedAt?: Date | string | null;
  /** false when a driver cancel re-dispatched the trip instead of ending it. */
  tripCancelled: boolean;
  /** One per cancellation event, e.g. `cancel:<trip>` or `cancel:<trip>:redispatch:<driver>:<n>`. */
  idempotencyKey: string;
}

/**
 * Evaluates the active policy and records the outcome in ride_cancellations.
 * SHADOW: recorded only, nobody is charged or blocked.
 * ENFORCE: the penalty is created in the same transaction; an auto-approved one is
 * settled from the driver's main wallet / credited to the driver at once.
 */
export const CancellationFeeService = {
  async record(
    input: RecordCancellationInput
  ): Promise<{ recorded: boolean; id?: string; penalty?: any; refund?: any }> {
    const config = await FinanceConfigService.getConfig();
    if (config.enforcement_mode === 'OFF') return { recorded: false };

    const policy = await FinanceConfigService.getActivePolicy();
    if (!policy) {
      logger.warn(
        `No active cancellation policy: cancellation of trip ${input.tripId} not evaluated`
      );
      return { recorded: false };
    }

    const ev = evaluateCancellation(
      {
        previousStatus: input.previousStatus,
        cancelledBy: input.cancelledBy,
        cancelReason: input.cancelReason || null,
        hasDriver: !!input.driverId,
        acceptedAt: input.acceptedAt,
      },
      policy.rules
    );

    const client = await getClient();
    let rc: any;
    let penalty: any = null;
    let refund: any = null;
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `INSERT INTO ride_cancellations
         (trip_id, user_id, driver_id, cancelled_by, cancel_reason, stage, trip_cancelled,
          policy_id, policy_version, fee_party, computed_fee_paise, decision, enforcement_mode,
          evaluation, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING *`,
        [
          input.tripId,
          input.userId || null,
          input.driverId || null,
          input.cancelledBy,
          input.cancelReason || null,
          ev.stage,
          input.tripCancelled,
          policy.id,
          policy.version,
          ev.feeParty,
          ev.feePaise,
          ev.decision,
          config.enforcement_mode,
          JSON.stringify({
            rule: ev.rule,
            stage_fee_paise: ev.stageFeePaise,
            driver_compensation_paise: ev.driverCompensationPaise,
            seconds_since_accept: ev.secondsSinceAccept,
            previous_status: input.previousStatus,
          }),
          input.idempotencyKey,
        ]
      );
      rc = res.rows[0];
      if (rc) {
        penalty = await PenaltyService.createForCancellation(client, rc);
        // Already paid for the trip: the money goes back to the customer wallet.
        refund = await RefundService.createForCancelledTrip(client, rc);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (rc) {
      logger.info(
        `[finance:${config.enforcement_mode}] trip ${input.tripId} cancelled by ${input.cancelledBy} at ${ev.stage}: ` +
          `${ev.decision} fee ${ev.feePaise} paise (${ev.rule})` +
          (penalty
            ? `; penalty ${penalty.id} ${penalty.status}, owed ${penalty.outstanding_paise} paise`
            : '') +
          (refund ? `; refund ${refund.id} ${refund.status} ${refund.refund_paise} paise` : '')
      );
    }
    return { recorded: !!rc, id: rc?.id, penalty, refund };
  },

  /** For hooks in the cancel flow: never throws, so recording can never block a cancellation. */
  async recordSafely(input: RecordCancellationInput): Promise<void> {
    try {
      await this.record(input);
    } catch (err: any) {
      logger.error(
        `Failed to record cancellation for trip ${input.tripId}: ${err?.message || err}`
      );
    }
  },
};
