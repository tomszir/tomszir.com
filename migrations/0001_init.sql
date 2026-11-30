-- D1 schema for tomszir.com signals, field notes, rate limits, and private aggregate analytics.
-- Apply locally:  pnpm wrangler d1 migrations apply tomszir-site --local
-- Apply remote:   pnpm wrangler d1 migrations apply tomszir-site --remote

CREATE TABLE IF NOT EXISTS signals (
  post_slug TEXT NOT NULL,
  section_slug TEXT NOT NULL DEFAULT '',
  voter_hash TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1 CHECK (count >= 1 AND count <= 5),
  distance_km INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (post_slug, section_slug, voter_hash)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_signals_post ON signals (post_slug, section_slug);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_id INTEGER,
  post_slug TEXT NOT NULL,
  section_slug TEXT NOT NULL DEFAULT '',
  section_title TEXT NOT NULL DEFAULT '',
  author_name TEXT NOT NULL,
  author_url TEXT NOT NULL DEFAULT '',
  github_login TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  distance_km INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('approved', 'pending', 'rejected')),
  mod_reason TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_notes_post_status ON notes (post_slug, status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_notes_parent ON notes (parent_id);
CREATE INDEX IF NOT EXISTS idx_notes_ip_created ON notes (ip_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notes_status ON notes (status, created_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT PRIMARY KEY,
  hits INTEGER NOT NULL DEFAULT 1,
  reset_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits (reset_at);

-- Cookie-free, zero-PII daily rollups so `mise run stats` works via Wrangler D1 out of the box.
CREATE TABLE IF NOT EXISTS daily_events (
  day TEXT NOT NULL,
  path TEXT NOT NULL,
  event TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (day, path, event)
) STRICT;

CREATE TABLE IF NOT EXISTS daily_sources (
  day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('referrer', 'country', 'device')),
  value TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (day, kind, value)
) STRICT;
