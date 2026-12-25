-- Local development seed data (never executed against production)
CREATE TABLE IF NOT EXISTS first_party_events (
  event_id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  path TEXT NOT NULL,
  is_internal INTEGER NOT NULL DEFAULT 0,
  traffic TEXT NOT NULL DEFAULT 'human',
  utm_source TEXT,
  props_json TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL
);

INSERT OR IGNORE INTO first_party_events (event_id, event_name, visitor_id, path, is_internal, traffic, utm_source, props_json, occurred_at)
VALUES ('seed-ev-001', 'game_loaded', 'seed-visitor', '/games/demo/', 1, 'internal', 'qa', '{}', '2026-12-20T00:00:00.000Z');
