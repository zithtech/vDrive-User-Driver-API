import { query } from '../../shared/database';
import { SosEvent, SosEventLog, SosLocation, TrustedContact } from './sos.model';
import { SosActorType, SosLogAction } from './sos.constants';

export class SosRepository {
  static async createSosEvent(
    user_id: string,
    user_type: 'driver' | 'customer',
    trip_id?: string
  ): Promise<SosEvent> {
    const result = await query(
      'INSERT INTO sos_events (user_id, user_type, trip_id, status) VALUES ($1, $2, $3, $4) RETURNING *',
      [user_id, user_type, trip_id, 'ACTIVE']
    );
    return result.rows[0];
  }

  static async addSosLocation(sos_id: string, latitude: number, longitude: number): Promise<void> {
    await query('INSERT INTO sos_locations (sos_id, latitude, longitude) VALUES ($1, $2, $3)', [
      sos_id,
      latitude,
      longitude,
    ]);
  }

  /**
   * Resolve an ACTIVE alert and record who resolved it and how.
   * Returns null if it was not active (already resolved) so callers can report a conflict.
   */
  static async resolveSosEvent(
    id: string,
    details: {
      resolved_by?: string | null;
      resolved_by_type: SosActorType;
      reason?: string | null;
      actions_taken?: string[] | null;
      resolution_notes?: string | null;
    }
  ): Promise<SosEvent | null> {
    const result = await query(
      `UPDATE sos_events
          SET status = 'RESOLVED',
              resolved_at = CURRENT_TIMESTAMP,
              resolved_by = $2,
              resolved_by_type = $3,
              reason = COALESCE($4, reason),
              actions_taken = COALESCE($5, actions_taken),
              resolution_notes = COALESCE($6, resolution_notes)
        WHERE id = $1 AND status = 'ACTIVE'
        RETURNING *`,
      [
        id,
        details.resolved_by ?? null,
        details.resolved_by_type,
        details.reason ?? null,
        details.actions_taken ?? null,
        details.resolution_notes ?? null,
      ]
    );
    return result.rows[0] || null;
  }

  /** Mark an ACTIVE alert as being handled by an admin. */
  static async acknowledgeSosEvent(id: string, adminId: string): Promise<SosEvent | null> {
    const result = await query(
      `UPDATE sos_events
          SET acknowledged_by = $2, acknowledged_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND status = 'ACTIVE'
        RETURNING *`,
      [id, adminId]
    );
    return result.rows[0] || null;
  }

  static async addLog(
    sos_id: string,
    actor_type: SosActorType,
    actor_id: string | null,
    action: SosLogAction,
    note?: string | null,
    meta?: Record<string, unknown> | null
  ): Promise<SosEventLog> {
    const result = await query(
      `INSERT INTO sos_event_logs (sos_id, actor_type, actor_id, action, note, meta)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [sos_id, actor_type, actor_id, action, note ?? null, meta ? JSON.stringify(meta) : null]
    );
    return result.rows[0];
  }

  /** Timeline for one alert, oldest first, with admin names resolved. */
  static async getLogs(sos_id: string): Promise<SosEventLog[]> {
    const result = await query(
      `SELECT l.*,
              CASE WHEN l.actor_type = 'admin' THEN a.name END AS actor_name
         FROM sos_event_logs l
         LEFT JOIN admin_users a ON l.actor_type = 'admin' AND a.id::text = l.actor_id
        WHERE l.sos_id = $1
        ORDER BY l.created_at ASC, l.id ASC`,
      [sos_id]
    );
    return result.rows;
  }

  static async getAdminName(adminId?: string | null): Promise<string | null> {
    if (!adminId) return null;
    const result = await query('SELECT name FROM admin_users WHERE id::text = $1 LIMIT 1', [adminId]);
    return result.rows[0]?.name || null;
  }

  static async findById(id: string): Promise<SosEvent | null> {
    const result = await query('SELECT * FROM sos_events WHERE id = $1', [id]);
    return result.rows[0] || null;
  }

  static async findActiveSosByUser(
    user_id: string,
    user_type: 'driver' | 'customer'
  ): Promise<SosEvent | null> {
    const result = await query(
      "SELECT * FROM sos_events WHERE user_id = $1 AND user_type = $2 AND status = 'ACTIVE' LIMIT 1",
      [user_id, user_type]
    );
    return result.rows[0] || null;
  }

  static async findAllActiveSos(): Promise<SosEvent[]> {
    const result = await query(
      "SELECT * FROM sos_events WHERE status = 'ACTIVE' ORDER BY created_at DESC"
    );
    return result.rows;
  }

  static async getTrustedContacts(
    user_id: string,
    user_type: 'driver' | 'customer'
  ): Promise<TrustedContact[]> {
    const result = await query(
      'SELECT * FROM trusted_contacts WHERE user_id = $1 AND user_type = $2',
      [user_id, user_type]
    );
    return result.rows;
  }

  static async addTrustedContact(
    user_id: string,
    user_type: 'driver' | 'customer',
    name: string,
    phone: string,
    relationship?: string
  ): Promise<TrustedContact> {
    const existingContactsCount = await query(
      'SELECT COUNT(*) FROM trusted_contacts WHERE user_id = $1 AND user_type = $2',
      [user_id, user_type]
    );
    if (parseInt(existingContactsCount.rows[0].count) >= 5) {
      throw new Error('Maximum number of trusted contacts reached');
    }
    const result = await query(
      'INSERT INTO trusted_contacts (user_id, user_type, name, phone, relationship) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [user_id, user_type, name, phone, relationship || null]
    );
    return result.rows[0];
  }

  static async removeTrustedContact(id: string, user_id: string): Promise<void> {
    await query('DELETE FROM trusted_contacts WHERE id = $1 AND user_id = $2', [id, user_id]);
  }

  static async findAllSosHistory(
    filters?: { status?: string; user_type?: string; from_date?: string; to_date?: string },
    page: number = 1,
    limit: number = 20
  ): Promise<{ data: any[]; total: number }> {
    let whereClause = 'WHERE 1=1';
    const params: any[] = [];
    let paramIndex = 1;

    if (filters?.status && filters.status !== 'all') {
      whereClause += ` AND se.status = $${paramIndex++}`;
      params.push(filters.status.toUpperCase());
    }
    if (filters?.user_type && filters.user_type !== 'all') {
      whereClause += ` AND se.user_type = $${paramIndex++}`;
      params.push(filters.user_type.toLowerCase());
    }
    if (filters?.from_date) {
      whereClause += ` AND se.created_at >= $${paramIndex++}`;
      params.push(filters.from_date);
    }
    if (filters?.to_date) {
      whereClause += ` AND se.created_at <= $${paramIndex++}`;
      params.push(filters.to_date);
    }

    const offset = (page - 1) * limit;

    const countResult = await query(
      `SELECT COUNT(*) FROM sos_events se ${whereClause}`,
      params
    );
    const total = parseInt(countResult.rows[0].count);

    const dataResult = await query(
      `SELECT se.*,
        CASE 
          WHEN se.user_type = 'driver' THEN (SELECT full_name FROM drivers WHERE id = se.user_id)
          ELSE (SELECT full_name FROM users WHERE id = se.user_id)
        END AS user_name,
        CASE 
          WHEN se.user_type = 'driver' THEN (SELECT phone_number FROM drivers WHERE id = se.user_id)
          ELSE (SELECT phone_number FROM users WHERE id = se.user_id)
        END AS user_phone,
        CASE 
          WHEN se.user_type = 'driver' THEN (SELECT t2d_id FROM drivers WHERE id = se.user_id)
          ELSE (SELECT user_code FROM users WHERE id = se.user_id)
        END AS user_code,
        CASE 
          WHEN se.user_type = 'driver' THEN (SELECT profile_pic_url FROM drivers WHERE id = se.user_id)
          ELSE (SELECT profile_url FROM users WHERE id = se.user_id)
        END AS profile_pic,
        (SELECT name FROM admin_users WHERE id::text = se.acknowledged_by) AS acknowledged_by_name,
        CASE WHEN se.resolved_by_type = 'admin'
          THEN (SELECT name FROM admin_users WHERE id::text = se.resolved_by)
        END AS resolved_by_name,
        t.trip_id AS trip_ref_id,
        (SELECT trip_code FROM trips WHERE trip_id = se.trip_id) AS trip_code,
        t.pickup_address,
        t.drop_address,
        t.trip_status
      FROM sos_events se
      LEFT JOIN trips t ON se.trip_id = t.trip_id
      ${whereClause}
      ORDER BY se.created_at DESC
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}`,
      [...params, limit, offset]
    );

    return { data: dataResult.rows, total };
  }
}
