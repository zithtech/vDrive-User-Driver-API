-- ============================================================================
-- Time-based ride pricing: estimate snapshot, pricing version, ride timers,
-- day-halt events and final fare on each trip.
-- Run this against your PostgreSQL database BEFORE making a time-based pricing
-- version live in the admin panel. Safe to run more than once.
--
-- Money is integer paise, durations are integer seconds.
-- Existing (legacy) trips are untouched: pricing_model stays NULL for them and
-- their stored base_fare / total_fare remain the record of what was charged.
-- ============================================================================

-- 1. Pricing columns on the trip
ALTER TABLE trips
  -- Which pricing system priced this trip: NULL = legacy distance-based, 'time_based' = new.
  ADD COLUMN IF NOT EXISTS pricing_model                VARCHAR(20),
  ADD COLUMN IF NOT EXISTS pricing_config_id            UUID,          -- ride_pricing_configs.id (admin DB table)
  ADD COLUMN IF NOT EXISTS pricing_version              INT,

  -- Estimate at booking (latest revision; every revision is in trip_fare_estimates)
  ADD COLUMN IF NOT EXISTS estimated_distance_m         INT,
  ADD COLUMN IF NOT EXISTS estimated_ride_seconds       INT,
  ADD COLUMN IF NOT EXISTS estimated_pickup_seconds     INT,
  ADD COLUMN IF NOT EXISTS estimated_pickup_fare_paise  INT,
  ADD COLUMN IF NOT EXISTS estimated_ride_fare_paise    INT,
  ADD COLUMN IF NOT EXISTS estimated_total_fare_paise   INT,           -- before tax
  ADD COLUMN IF NOT EXISTS estimated_tax_paise          INT,
  ADD COLUMN IF NOT EXISTS estimate_revision            INT,

  -- Pickup allowance is the ESTIMATED pickup time, locked when the driver accepts
  ADD COLUMN IF NOT EXISTS pickup_allowance_locked_at   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS pickup_origin_lat            NUMERIC(10,7), -- driver position at accept (pickup estimate origin)
  ADD COLUMN IF NOT EXISTS pickup_origin_lng            NUMERIC(10,7),

  -- Lifecycle timestamps the ride timer is built from (server clock only)
  ADD COLUMN IF NOT EXISTS pickup_started_at            TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS arrived_at                   TIMESTAMPTZ,

  -- Actuals, written once when the fare is finalised
  ADD COLUMN IF NOT EXISTS actual_pickup_seconds        INT,           -- reporting only; not charged
  ADD COLUMN IF NOT EXISTS actual_ride_seconds          INT,           -- active time incl. normal waiting, excl. day halts
  ADD COLUMN IF NOT EXISTS waiting_seconds              INT,           -- part of actual_ride_seconds, shown separately
  ADD COLUMN IF NOT EXISTS day_halt_count               INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_day_halt_paise         INT NOT NULL DEFAULT 0,

  -- Final fare (locked once set; payment retries reuse it)
  ADD COLUMN IF NOT EXISTS final_pickup_fare_paise      INT,
  ADD COLUMN IF NOT EXISTS final_ride_fare_paise        INT,
  ADD COLUMN IF NOT EXISTS final_day_halt_fare_paise    INT,
  ADD COLUMN IF NOT EXISTS final_tax_paise              INT,
  ADD COLUMN IF NOT EXISTS final_total_fare_paise       INT,
  ADD COLUMN IF NOT EXISTS fare_finalized_at            TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'trips_pricing_model_check') THEN
    ALTER TABLE trips ADD CONSTRAINT trips_pricing_model_check
      CHECK (pricing_model IS NULL OR pricing_model IN ('time_based'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'trips_time_based_has_version') THEN
    ALTER TABLE trips ADD CONSTRAINT trips_time_based_has_version
      CHECK (pricing_model IS DISTINCT FROM 'time_based' OR (pricing_config_id IS NOT NULL AND pricing_version IS NOT NULL));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_trips_pricing_config ON trips (pricing_config_id) WHERE pricing_config_id IS NOT NULL;

-- 2. Every estimate revision, never overwritten.
--    BOOKED = original estimate; DRIVER_ASSIGNED = pickup allowance added; DESTINATION_CHANGED, ...
CREATE TABLE IF NOT EXISTS trip_fare_estimates (
  id                  BIGSERIAL PRIMARY KEY,
  trip_id             UUID NOT NULL REFERENCES trips(trip_id) ON DELETE CASCADE,
  revision            INT NOT NULL,
  reason              VARCHAR(30) NOT NULL,
  pricing_config_id   UUID NOT NULL,
  pricing_version     INT NOT NULL,
  pickup_fare_paise   INT NOT NULL,
  ride_fare_paise     INT NOT NULL,
  total_fare_paise    INT NOT NULL,           -- before tax
  tax_paise           INT NOT NULL DEFAULT 0,
  snapshot            JSONB NOT NULL,         -- full estimate from the pricing engine (route, rates, taxes)
  actor_type          VARCHAR(20),            -- customer | driver | system | admin
  actor_id            TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (trip_id, revision)
);

-- 3. Day-halt events. Each approved halt is charged its fixed amount once.
CREATE TABLE IF NOT EXISTS trip_day_halts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id             UUID NOT NULL REFERENCES trips(trip_id) ON DELETE CASCADE,
  pricing_config_id   UUID NOT NULL,
  started_at          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resumed_at          TIMESTAMPTZ,
  duration_seconds    INT GENERATED ALWAYS AS (
                        CASE WHEN resumed_at IS NULL THEN NULL
                             ELSE GREATEST(0, EXTRACT(EPOCH FROM (resumed_at - started_at))::INT) END
                      ) STORED,
  fixed_amount_paise  INT NOT NULL CHECK (fixed_amount_paise >= 0),  -- copied from the trip's pricing version
  status              VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED')),
  approval_status     VARCHAR(20) NOT NULL DEFAULT 'APPROVED' CHECK (approval_status IN ('PENDING', 'APPROVED', 'REJECTED')),
  charge_status       VARCHAR(20) NOT NULL DEFAULT 'CHARGEABLE' CHECK (charge_status IN ('CHARGEABLE', 'WAIVED')),
  previous_status     VARCHAR(30),            -- trip status to return to on resume (LIVE, WAITING, ...)
  created_by          TEXT,                   -- driver id
  idempotency_key     VARCHAR(100),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (resumed_at IS NULL OR resumed_at >= started_at)
);

ALTER TABLE trip_day_halts ADD COLUMN IF NOT EXISTS previous_status VARCHAR(30);

-- At most one open halt per trip; a retried request with the same key can't create a second halt.
CREATE UNIQUE INDEX IF NOT EXISTS uq_trip_day_halts_one_active ON trip_day_halts (trip_id) WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX IF NOT EXISTS uq_trip_day_halts_idem ON trip_day_halts (trip_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_trip_day_halts_trip ON trip_day_halts (trip_id, started_at);
