-- ============================================================================
-- Indexes for the admin Riders page and rider profile (vdrive-admin-BE):
--   * trips by rider: one rider's trips, cancellations, spend and rating
--   * SOS alerts by trip: alerts a driver raised on a rider's trips (Needs attention)
--   * deletion requests by rider: the latest request (Needs attention)
-- Without them every per-rider lookup scans the whole table.
--
-- CONCURRENTLY builds without blocking writes, so run this file OUTSIDE a transaction
-- (plain psql: psql "$DATABASE_URL" -f this_file.sql). Safe to run more than once.
-- ============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trips_user_id ON trips (user_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sos_events_trip_id ON sos_events (trip_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_deletion_requests_user_id ON deletion_requests (user_id, requested_at DESC);
