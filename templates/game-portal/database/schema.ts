export const firstPartyEvents = {
  name: 'first_party_events',
  columns: {
    event_id: 'TEXT PRIMARY KEY',
    event_name: 'TEXT NOT NULL',
    visitor_id: 'TEXT NOT NULL',
    path: 'TEXT NOT NULL',
    is_internal: 'INTEGER NOT NULL DEFAULT 0',
    traffic: "TEXT NOT NULL DEFAULT 'human'",
    utm_source: 'TEXT',
    props_json: 'TEXT NOT NULL',
    occurred_at: 'TEXT NOT NULL',
  },
} as const
