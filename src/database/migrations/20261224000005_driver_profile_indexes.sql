-- ============================================================================
-- Indexes for the admin driver profile and compliance checks (vdrive-admin-BE):
--   * trips by driver: rider ratings, the low-rating check, SOS on a driver's trips
--   * SOS by trip: alerts riders raised on a driver's trips
-- Without them each lookup scans the whole trips table once per driver.
--
-- CONCURRENTLY builds without blocking writes, so run this file OUTSIDE a transaction
-- (plain psql: psql "$DATABASE_URL" -f this_file.sql). Safe to run more than once.
-- ============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trips_driver_id ON trips (driver_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sos_events_trip_id ON sos_events (trip_id) WHERE trip_id IS NOT NULL;
