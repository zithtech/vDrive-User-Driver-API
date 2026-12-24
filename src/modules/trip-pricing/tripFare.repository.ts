import type { PoolClient } from 'pg';
import { getClient, query } from '../../shared/database';
import type { Trip } from '../trip/trip.model';

export interface EstimateRow {
  revision: number;
  reason: string;
  snapshot: any;
  created_at: string;
}

export interface DayHaltRow {
  id: string;
  trip_id: string;
  started_at: string;
  resumed_at: string | null;
  duration_seconds: number | null;
  fixed_amount_paise: number;
  status: 'ACTIVE' | 'COMPLETED';
  approval_status: 'PENDING' | 'APPROVED' | 'REJECTED';
  charge_status: 'CHARGEABLE' | 'WAIVED';
  previous_status: string | null;
  idempotency_key: string | null;
}

type Db = Pick<PoolClient, 'query'>;
const plain: Db = { query: query as any };

export const TripFareRepository = {
  /** Runs fn in one transaction with the trip row locked, so concurrent ride actions queue up. */
  async withLockedTrip<T>(tripId: string, fn: (tx: PoolClient, trip: Trip) => Promise<T>): Promise<T> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const res = await client.query(`SELECT * FROM trips WHERE trip_id = $1 FOR UPDATE`, [tripId]);
      if (!res.rows[0]) throw { statusCode: 404, message: 'Trip not found' };
      const out = await fn(client, res.rows[0]);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  async findTrip(tripId: string): Promise<Trip | null> {
    const res = await query(`SELECT * FROM trips WHERE trip_id = $1`, [tripId]);
    return res.rows[0] || null;
  },

  async latestEstimate(tripId: string, db: Db = plain): Promise<EstimateRow | null> {
    const res = await db.query(
      `SELECT revision, reason, snapshot, created_at FROM trip_fare_estimates
        WHERE trip_id = $1 ORDER BY revision DESC LIMIT 1`,
      [tripId]
    );
    return res.rows[0] || null;
  },

  async estimates(tripId: string): Promise<EstimateRow[]> {
    const res = await query(
      `SELECT revision, reason, snapshot, created_at FROM trip_fare_estimates WHERE trip_id = $1 ORDER BY revision`,
      [tripId]
    );
    return res.rows;
  },

  async insertEstimateRevision(
    db: Db,
    row: {
      trip_id: string;
      revision: number;
      reason: string;
      pricing_config_id: string;
      pricing_version: number;
      pickup_fare_paise: number;
      ride_fare_paise: number;
      total_fare_paise: number;
      tax_paise: number;
      snapshot: unknown;
      actor_type: string;
      actor_id: string | null;
    }
  ) {
    await db.query(
      `INSERT INTO trip_fare_estimates
         (trip_id, revision, reason, pricing_config_id, pricing_version, pickup_fare_paise, ride_fare_paise,
          total_fare_paise, tax_paise, snapshot, actor_type, actor_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)`,
      [
        row.trip_id,
        row.revision,
        row.reason,
        row.pricing_config_id,
        row.pricing_version,
        row.pickup_fare_paise,
        row.ride_fare_paise,
        row.total_fare_paise,
        row.tax_paise,
        JSON.stringify(row.snapshot),
        row.actor_type,
        row.actor_id,
      ]
    );
  },

  async halts(tripId: string, db: Db = plain): Promise<DayHaltRow[]> {
    const res = await db.query(`SELECT * FROM trip_day_halts WHERE trip_id = $1 ORDER BY started_at`, [tripId]);
    return res.rows;
  },

  async insertHalt(
    db: Db,
    h: { trip_id: string; pricing_config_id: string; amount: number; previous_status: string; driver_id: string | null; key: string | null }
  ): Promise<DayHaltRow> {
    const res = await db.query(
      `INSERT INTO trip_day_halts (trip_id, pricing_config_id, fixed_amount_paise, previous_status, created_by, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [h.trip_id, h.pricing_config_id, h.amount, h.previous_status, h.driver_id, h.key]
    );
    return res.rows[0];
  },

  async closeHalt(db: Db, haltId: string): Promise<DayHaltRow> {
    const res = await db.query(
      `UPDATE trip_day_halts SET resumed_at = NOW(), status = 'COMPLETED' WHERE id = $1 AND status = 'ACTIVE' RETURNING *`,
      [haltId]
    );
    return res.rows[0];
  },

  /** Updates columns on the locked trip (keys are fixed column names from this module, never user input). */
  async setTrip(db: Db, tripId: string, fields: Record<string, unknown>): Promise<Trip> {
    const keys = Object.keys(fields);
    const sets = keys.map((k, i) => `"${k}" = $${i + 1}`).join(', ');
    const res = await db.query(`UPDATE trips SET ${sets}, updated_at = NOW() WHERE trip_id = $${keys.length + 1} RETURNING *`, [
      ...keys.map((k) => fields[k]),
      tripId,
    ]);
    return res.rows[0];
  },

  async dbNow(db: Db): Promise<Date> {
    const res = await db.query(`SELECT NOW() AS now`);
    return new Date(res.rows[0].now);
  },
};
