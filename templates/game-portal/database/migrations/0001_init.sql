-- 0001_init.sql: First-party analytics & QA-isolated event table for AISaaS Game Portal
CREATE TABLE IF NOT EXISTS first_party_events (
  event_id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  path TEXT NOT NULL,
  is_internal INTEGER NOT NULL DEFAULT 0,
  traffic TEXT NOT NULL DEFAULT 'human',
  utm_source TEXT,
  props_json TEXT NOT NULL,
  occurred_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fpe_event_time ON first_party_events (event_name, occurred_at);
CREATE INDEX IF NOT EXISTS idx_fpe_traffic ON first_party_events (is_internal, occurred_at);
