export interface TrustedContact {
  id?: string;
  user_id: string;
  user_type: 'driver' | 'customer';
  name: string;
  phone: string;
  relationship?: string;
  created_at?: Date;
}

export interface SosEvent {
  id: string;
  user_id: string;
  user_type: 'driver' | 'customer';
  trip_id?: string;
  status: 'ACTIVE' | 'RESOLVED';
  created_at: Date;
  resolved_at?: Date;
  // Handling details (migration 20261223000001_sos_handling.sql)
  acknowledged_by?: string | null;
  acknowledged_at?: Date | null;
  reason?: string | null;
  actions_taken?: string[];
  resolution_notes?: string | null;
  resolved_by?: string | null;
  resolved_by_type?: string | null;
}

export interface SosEventLog {
  id: number;
  sos_id: string;
  actor_type: string;
  actor_id: string | null;
  actor_name?: string | null;
  action: string;
  note: string | null;
  meta: Record<string, unknown> | null;
  created_at: Date;
}

export interface SosLocation {
  id?: number;
  sos_id: string;
  latitude: number;
  longitude: number;
  timestamp: Date;
}
