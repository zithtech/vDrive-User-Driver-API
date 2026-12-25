-- ============================================================================
-- T2Drive IDs for everyone: drivers T2D-0154, riders T2DU-00895.
--
-- Drivers (drivers.t2d_id) had three generators:
--   * a column DEFAULT 'VDD' || lpad(nextval('driver_vdid_seq'), 4, '0')        → VDD0154
--   * admin offline onboarding, 'VD-' + 7 digits                                → VD-0000001
--   * the trigger trg_generate_t2d_id, 'T2D-' + nextval('t2d_id_seq'), only when t2d_id is
--     empty. Postgres fills the column default in before BEFORE INSERT triggers run, so the
--     trigger never fired.
-- Now the trigger is the only one (onboarding inserts NULL; see vdrive-admin-BE).
-- Riders (users.user_code) were 'VDU-' + 5 digits from users_seq; now 'T2DU-' + 5 digits.
--
-- Existing IDs keep their number: VDD0154 → T2D-0154, VDU-00895 → T2DU-00895. An ID whose
-- new form is already taken, any other old format (VD-0000001) and empty IDs get the next
-- free number instead. Nothing else stores these codes; old links (/drivers/VDD0154) stop
-- working.
--
-- lpad() truncates longer strings, so numbers are padded to at least 4 (drivers) or 5
-- (riders) digits and never cut: driver 12345 is T2D-12345, not T2D-1234.
--
-- One transaction. Safe to run more than once.
-- ============================================================================

BEGIN;

-- ── Drivers ──────────────────────────────────────────────────────────────────
ALTER TABLE drivers ALTER COLUMN t2d_id DROP DEFAULT;

CREATE OR REPLACE FUNCTION generate_t2d_id() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  n text;
BEGIN
  IF NEW.t2d_id IS NULL OR NEW.t2d_id = '' THEN
    n := nextval('t2d_id_seq')::text;
    NEW.t2d_id := 'T2D-' || LPAD(n, GREATEST(4, length(n)), '0');
  END IF;
  RETURN NEW;
END;
$$;

-- VDD0154 → T2D-0154, unless that ID is taken.
WITH renamed AS (
  SELECT id, 'T2D-' || LPAD(num, GREATEST(4, length(num)), '0') AS new_id
  FROM (SELECT id, (substring(t2d_id FROM '^VDD(\d+)$'))::bigint::text AS num FROM drivers WHERE t2d_id ~ '^VDD\d+$') q
)
UPDATE drivers d SET t2d_id = r.new_id
  FROM renamed r
 WHERE d.id = r.id
   AND NOT EXISTS (SELECT 1 FROM drivers e WHERE e.t2d_id = r.new_id);

-- New IDs continue after the highest one in use.
SELECT setval('t2d_id_seq', GREATEST(
  (SELECT last_value FROM t2d_id_seq),
  COALESCE((SELECT MAX((substring(t2d_id FROM '^T2D-(\d+)$'))::bigint) FROM drivers WHERE t2d_id ~ '^T2D-\d+$'), 0),
  1
));

-- Everything else (VD-0000001, a taken VDD number, empty): the next free number, oldest first.
UPDATE drivers d SET t2d_id = 'T2D-' || LPAD(n::text, GREATEST(4, length(n::text)), '0')
  FROM (
    SELECT id, nextval('t2d_id_seq') AS n
      FROM (SELECT id FROM drivers WHERE t2d_id IS NULL OR t2d_id !~ '^T2D-\d+$' ORDER BY created_at, id) o
  ) x
 WHERE d.id = x.id;

-- ── Riders ───────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION next_rider_code() RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT 'T2DU-' || LPAD(n::text, GREATEST(5, length(n::text)), '0') FROM (SELECT nextval('users_seq') AS n) s
$$;

ALTER TABLE users ALTER COLUMN user_code SET DEFAULT next_rider_code();

-- VDU-00895 → T2DU-00895, unless that code is taken.
WITH renamed AS (
  SELECT id, 'T2DU-' || LPAD(num, GREATEST(5, length(num)), '0') AS new_code
  FROM (SELECT id, (substring(user_code FROM '^VDU-(\d+)$'))::bigint::text AS num FROM users WHERE user_code ~ '^VDU-\d+$') q
)
UPDATE users u SET user_code = r.new_code
  FROM renamed r
 WHERE u.id = r.id
   AND NOT EXISTS (SELECT 1 FROM users e WHERE e.user_code = r.new_code);

SELECT setval('users_seq', GREATEST(
  (SELECT last_value FROM users_seq),
  COALESCE((SELECT MAX((substring(user_code FROM '^T2DU-(\d+)$'))::bigint) FROM users WHERE user_code ~ '^T2DU-\d+$'), 0),
  1
));

-- Duplicates, other formats and empty codes get the next free number, oldest first.
-- (A duplicate keeps its code on the oldest account only.)
UPDATE users u SET user_code = x.code
  FROM (
    SELECT id, next_rider_code() AS code
      FROM (
        SELECT id FROM (
          SELECT id, created_at, user_code,
                 ROW_NUMBER() OVER (PARTITION BY user_code ORDER BY created_at, id) AS k
            FROM users
        ) a
         WHERE user_code IS NULL OR user_code !~ '^T2DU-\d+$' OR k > 1
         ORDER BY created_at, id
      ) o
  ) x
 WHERE u.id = x.id;

-- Rider codes are looked up by admin links (/riders/T2DU-00895): keep them unique.
CREATE UNIQUE INDEX IF NOT EXISTS users_user_code_key ON users (user_code);

COMMIT;
