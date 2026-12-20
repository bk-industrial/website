-- BKIA Shop (D1). Apply once; seed/items.sql loads the starter items.
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('supply','machine')),
  area TEXT,
  make TEXT,
  model TEXT,
  manual_url TEXT,
  info_url TEXT,
  notes TEXT,
  buy_url TEXT,
  options TEXT, -- choices people pick from, one per line (screw sizes, grits)
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES items(id),
  variant TEXT, -- which option was picked, for items with options
  kind TEXT NOT NULL CHECK (kind IN ('low','out','problem','unsafe')),
  note TEXT,
  reporter_name TEXT,
  photo_key TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','handled')),
  confirmations INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  handled_at TEXT,
  handled_by TEXT,
  handled_note TEXT
);
-- One open report per item (and option); repeat scans bump it.
CREATE UNIQUE INDEX IF NOT EXISTS reports_one_open_v2 ON reports(item_id, COALESCE(variant, '')) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS reports_updated ON reports(updated_at);

CREATE TABLE IF NOT EXISTS alert_recipients (
  email TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Where mail to shop@bkindustrial.art is forwarded.
CREATE TABLE IF NOT EXISTS shop_inbox (
  email TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS admin_emails (
  email TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS login_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
