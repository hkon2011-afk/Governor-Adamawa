-- ---------------------------------------------------------------------------
-- CatalogValue — PostgreSQL schema
--
-- Apply with:  psql "$DATABASE_URL" -f db/schema.sql
--        or:   npm run db:migrate
--
-- The script is idempotent: it can be re-run safely.
-- ---------------------------------------------------------------------------

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- --- Users -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email          TEXT NOT NULL,
  email_lower    TEXT GENERATED ALWAYS AS (lower(email)) STORED,
  name           TEXT,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at  TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_key ON users (email_lower);

-- --- Saved valuation reports -----------------------------------------------
--
-- `result` holds the full ValuationResult document. Keeping the whole
-- immutable document means a saved report always renders exactly as it did on
-- the day it was produced, even after the engine's defaults change — which is
-- essential for anything that behaves like a financial record.

CREATE TABLE IF NOT EXISTS valuations (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            UUID REFERENCES users (id) ON DELETE CASCADE,
  spotify_artist_id  TEXT NOT NULL,
  artist_name        TEXT NOT NULL,
  -- Denormalised headline figures so list/compare views do not have to parse
  -- the full JSON document.
  value_low          NUMERIC(16, 2) NOT NULL,
  value_base         NUMERIC(16, 2) NOT NULL,
  value_high         NUMERIC(16, 2) NOT NULL,
  confidence         INTEGER NOT NULL,
  annual_revenue     NUMERIC(16, 2),
  daily_streams      NUMERIC(16, 2),
  catalog_size       INTEGER NOT NULL DEFAULT 0,
  quality_score      INTEGER,
  momentum_score     INTEGER,
  contains_mock_data BOOLEAN NOT NULL DEFAULT FALSE,
  engine_version     TEXT NOT NULL DEFAULT '1.0.0',
  result             JSONB NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS valuations_user_created_idx ON valuations (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS valuations_artist_idx       ON valuations (spotify_artist_id, created_at DESC);

-- --- Share links ------------------------------------------------------------
--
-- A share token exposes a read-only report. Tokens are random and revocable;
-- expiry is enforced in the query, not only in the application.

CREATE TABLE IF NOT EXISTS valuation_shares (
  token        TEXT PRIMARY KEY,
  valuation_id UUID NOT NULL REFERENCES valuations (id) ON DELETE CASCADE,
  created_by   UUID REFERENCES users (id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ,
  revoked      BOOLEAN NOT NULL DEFAULT FALSE,
  view_count   INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS valuation_shares_valuation_idx ON valuation_shares (valuation_id);

-- --- Application configuration ---------------------------------------------
--
-- Single-row-per-key store for the admin panel. Nothing in the engine reads a
-- hard-coded economic assumption; the defaults in src/lib/valuation/config.ts
-- are merged with whatever is stored here.

CREATE TABLE IF NOT EXISTS app_config (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID REFERENCES users (id) ON DELETE SET NULL
);

-- --- Usage events -----------------------------------------------------------

CREATE TABLE IF NOT EXISTS usage_events (
  id         BIGSERIAL PRIMARY KEY,
  user_id    UUID REFERENCES users (id) ON DELETE SET NULL,
  event      TEXT NOT NULL,
  artist_id  TEXT,
  metadata   JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS usage_events_created_idx ON usage_events (created_at DESC);
CREATE INDEX IF NOT EXISTS usage_events_event_idx   ON usage_events (event, created_at DESC);

-- --- Rate limiting ----------------------------------------------------------
--
-- Fixed-window counters. Cheap, adequate for this workload, and durable across
-- serverless invocations in a way an in-process map is not.

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket       TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  hits         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_start)
);

CREATE INDEX IF NOT EXISTS rate_limits_window_idx ON rate_limits (window_start);

-- --- Maintenance ------------------------------------------------------------

CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS users_touch_updated_at ON users;
CREATE TRIGGER users_touch_updated_at
  BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
