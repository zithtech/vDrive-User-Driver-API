-- Minimal stand-ins for the pre-existing tables that the finance migrations
-- (20261224000003, 20261224000004) alter or reference. Only the columns the
-- finance code reads are here; the real tables have many more.
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_balance numeric,
  is_deleted boolean DEFAULT false
);
CREATE TABLE drivers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_balance numeric,
  is_deleted boolean DEFAULT false
);
CREATE TABLE trips (
  trip_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_code varchar,
  user_id uuid,
  driver_id uuid,
  trip_status varchar DEFAULT 'CANCELLED',
  payment_status varchar DEFAULT 'PENDING',
  paid_amount numeric DEFAULT 0,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE user_wallets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  balance numeric DEFAULT 0,
  currency varchar DEFAULT 'INR',
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
CREATE TABLE user_wallet_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount numeric NOT NULL,
  transaction_type varchar NOT NULL,
  description text,
  reference_id varchar,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE driver_wallets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id uuid NOT NULL UNIQUE REFERENCES drivers(id) ON DELETE CASCADE,
  balance numeric NOT NULL DEFAULT 0,
  currency varchar NOT NULL DEFAULT 'INR',
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
CREATE TABLE driver_wallet_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id uuid NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  amount numeric NOT NULL,
  transaction_type varchar NOT NULL,
  description text,
  reference_id varchar,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE system_config (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key varchar NOT NULL UNIQUE,
  value jsonb,
  description text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
