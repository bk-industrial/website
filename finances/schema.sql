-- BKIA Finances (D1). No member data lives in this repo: everything below is loaded into D1.
-- Money is stored in integer cents. Periods are 'YYYY-MM'. Dates are 'YYYY-MM-DD' (New York).

CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  short TEXT,                 -- name the shared sheet's Cost Log uses (e.g. "John K")
  email TEXT,                 -- for member sign-in and matching forwarded receipts (lowercase)
  emails_extra TEXT,          -- other addresses they send from, one per line
  aliases TEXT,               -- names that appear on payment alerts, one per line
  type TEXT NOT NULL DEFAULT 'full' CHECK (type IN ('full','flex','flex_laser','other')),
  dues_cents INTEGER NOT NULL DEFAULT 0,
  pays_by TEXT NOT NULL DEFAULT 'amex_zelle' CHECK (pays_by IN ('amex_zelle','sofi_zelle','novo_chase','direct_ach','other','none')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','leaving','left','joining')),
  deposit_cents INTEGER,      -- deposit per the roster (sheet)
  split_weight REAL,          -- share used for the monthly member invoice (see invoice rules)
  notes TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- What each member owes in a period (0 when paused).
CREATE TABLE IF NOT EXISTS expected (
  member_id INTEGER NOT NULL REFERENCES members(id),
  period TEXT NOT NULL,
  cents INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY (member_id, period)
);

-- The dashboard's own ledger, built from sources (bank alerts, invoices, receipts, replies).
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  txn_date TEXT NOT NULL,
  period TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('dues','dues_offset','deposit_in','deposit_refund','landlord_invoice','landlord_payment','expense','reimbursement','other_in','other_out')),
  member_id INTEGER REFERENCES members(id),
  counterparty TEXT,
  cents INTEGER NOT NULL CHECK (cents >= 0),
  account TEXT NOT NULL DEFAULT 'other' CHECK (account IN ('amex_business','sofi_personal','chase_bkia','direct_ach','member_paid','other')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('zelle_alert','sofi_alert','novo_alert','invoice','member_reply','gabe','receipt','sheet','inferred','manual')),
  source_ref TEXT UNIQUE,     -- e.g. a mail message id; used to skip duplicates on re-import
  confidence TEXT NOT NULL DEFAULT 'confirmed' CHECK (confidence IN ('confirmed','inferred','unverified')),
  personal INTEGER NOT NULL DEFAULT 0, -- landed in / paid from Gabe's personal account; reconciled separately, never netted
  suite TEXT,
  invoice_no TEXT,
  line TEXT,                  -- landlord invoice line: 'rent' | 'electricity' | 'other'
  expense_id INTEGER REFERENCES expenses(id), -- set when this entry comes from an approved expense
  note TEXT,
  import_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS ledger_period ON ledger(period, kind);
CREATE INDEX IF NOT EXISTS ledger_member ON ledger(member_id, period);

-- Expenses members submit (forwarded to expenses@ or uploaded). Approved ones credit what they owe.
CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER REFERENCES members(id),     -- null until matched
  submitted_via TEXT NOT NULL CHECK (submitted_via IN ('email','upload','admin')),
  from_email TEXT,            -- sender address of a forwarded receipt
  sender_verified INTEGER NOT NULL DEFAULT 0,   -- DKIM/SPF aligned with the From domain
  subject TEXT,
  vendor TEXT,
  description TEXT,
  purchase_date TEXT,
  cents INTEGER,              -- amount claimed (null if it couldn't be read)
  category TEXT,              -- 'shop_project' | 'operating' | 'other'
  period TEXT,                -- month whose invoice it credits
  status TEXT NOT NULL DEFAULT 'review' CHECK (status IN ('review','approved','rejected')),
  review_reason TEXT,         -- why it needs an admin (unknown sender, no amount, looks personal...)
  decided_by TEXT,
  decided_at TEXT,
  decision_note TEXT,
  body_text TEXT,             -- plain text of the forwarded mail (trimmed)
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS expense_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  expense_id INTEGER NOT NULL REFERENCES expenses(id),
  kv_key TEXT NOT NULL,
  filename TEXT,
  content_type TEXT,
  bytes INTEGER
);

-- Monthly member invoices ("like Jesse's"), computed when the landlord's invoices for a period are in.
-- Mail that Cloudflare refused (sign-in links). Shown to admins on /admin.
CREATE TABLE IF NOT EXISTS mail_failures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  code TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS member_invoices (
  period TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,         -- plain text, ready to paste into an email
  html_body TEXT,             -- the same email as HTML with the split table (added Dec 2026; ALTER TABLE on existing DBs)
  lines_json TEXT NOT NULL,   -- per-member breakdown
  computed_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'computed' CHECK (status IN ('computed','drafted','sent')),
  drafted_at TEXT,
  note TEXT
);

-- Snapshot of the shared sheet's Cost Log, for the "vs sheet" comparison.
CREATE TABLE IF NOT EXISTS sheet_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id INTEGER,
  row_date TEXT,
  description TEXT,
  from_party TEXT,
  to_party TEXT,
  method TEXT,
  cents INTEGER,              -- signed, as in the sheet
  category TEXT,
  notes TEXT,
  period TEXT,
  kind TEXT,
  member_id INTEGER
);
CREATE INDEX IF NOT EXISTS sheet_period ON sheet_rows(period, kind);

CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  summary TEXT
);
-- A monthly routine inserts JSON here through the D1 API; the worker validates and applies it.
CREATE TABLE IF NOT EXISTS staged_imports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  processed_at TEXT,
  result TEXT
);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

-- Who changed or approved what, and when. Written by the app (src/records.js); never edited.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,       -- an admin's email, "auto" for the app's own approvals, "system" for scheduled work
  action TEXT NOT NULL,      -- e.g. expense_approve, ledger_edit (labels in text.json records.actions)
  target TEXT,               -- e.g. expense:12, ledger:40, member:3, invoice:2027-01
  detail TEXT                -- JSON: the values, or { field: [before, after] } for edits
);
CREATE INDEX IF NOT EXISTS audit_log_target ON audit_log (target, id);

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
  role TEXT NOT NULL CHECK (role IN ('admin','member')),
  member_id INTEGER,
  expires_at INTEGER NOT NULL
);

-- Fund reconciliation with the sheet: one row per difference line (reconcile.js). Admins record a decision and a
-- note; finding is what the mail showed when it was checked. Nothing here changes the ledger or the sheet.
CREATE TABLE IF NOT EXISTS fund_review (
  key TEXT PRIMARY KEY,      -- e.g. dues:2026-07:19, cost:176, rest
  finding TEXT,
  finding_at TEXT,
  suggest TEXT,              -- open | sheet | app | both: where the evidence points
  decision TEXT,             -- open | sheet | app | both
  note TEXT,
  decided_by TEXT,
  decided_at TEXT
);
