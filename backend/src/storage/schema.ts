export const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    login TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('ТЛ', 'QA'))
  )`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled BOOLEAN NOT NULL DEFAULT FALSE`,
  `CREATE TABLE IF NOT EXISTS catalog_cache (
    id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    rows JSONB NOT NULL,
    refreshed_at TIMESTAMPTZ NOT NULL
  )`,
  `ALTER TABLE catalog_cache ADD COLUMN IF NOT EXISTS refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
  `CREATE TABLE IF NOT EXISTS keitaro_catalog (
    id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    rows JSONB NOT NULL,
    refreshed_at TIMESTAMPTZ NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS catalog_query (
    id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    query JSONB NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS reports (
    id UUID PRIMARY KEY,
    human_id TEXT NOT NULL,
    owner_login TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    payload JSONB NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_reports_human_created ON reports (human_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_reports_created ON reports (created_at)`,
  `CREATE TABLE IF NOT EXISTS admin_rules (
    id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    rules JSONB NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cost_entries (
    id UUID PRIMARY KEY,
    provider_usage JSONB NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    login TEXT NOT NULL,
    role TEXT NOT NULL,
    source TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
  )`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS absolute_expires_at TIMESTAMPTZ`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS password_fingerprint TEXT`,
  `CREATE TABLE IF NOT EXISTS login_attempts (
    subject TEXT PRIMARY KEY,
    failures INT NOT NULL,
    window_started TIMESTAMPTZ NOT NULL,
    locked_until TIMESTAMPTZ
  )`,
  `CREATE TABLE IF NOT EXISTS active_checks (
    id UUID PRIMARY KEY,
    owner_login TEXT NOT NULL,
    payload JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
  )`,
  `ALTER TABLE active_checks ADD COLUMN IF NOT EXISTS lease_owner TEXT`,
  `ALTER TABLE active_checks ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS check_archives (
    id UUID PRIMARY KEY,
    body BYTEA NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS check_stats (
    id UUID PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL,
    owner_login TEXT NOT NULL,
    ai_profile_id TEXT NOT NULL,
    ai_profile_label TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_check_stats_created ON check_stats (created_at)`,
];
