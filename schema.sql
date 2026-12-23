-- AI webinar voice caller schema. Apply with:
--   npx wrangler d1 execute ai-webinar-voice-caller-db --local --file=./schema.sql
--   npx wrangler d1 execute ai-webinar-voice-caller-db --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS registrants (
  id TEXT PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  phone_e164 TEXT NOT NULL,
  voice_consent INTEGER NOT NULL DEFAULT 0,
  session_id TEXT NOT NULL,
  session_label TEXT NOT NULL DEFAULT '',
  show_start_iso TEXT NOT NULL,
  join_url TEXT NOT NULL DEFAULT '',
  registered_at TEXT NOT NULL,
  joined_live INTEGER NOT NULL DEFAULT 0,
  joined_at TEXT,
  is_test INTEGER NOT NULL DEFAULT 0,
  skip_welcome INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_registrants_unique_show
  ON registrants (phone_e164, show_start_iso);
CREATE INDEX IF NOT EXISTS idx_registrants_show_start
  ON registrants (show_start_iso);
CREATE INDEX IF NOT EXISTS idx_registrants_email
  ON registrants (email);
CREATE INDEX IF NOT EXISTS idx_registrants_session
  ON registrants (session_id, show_start_iso);

CREATE TABLE IF NOT EXISTS call_dispatches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  registrant_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  flow TEXT NOT NULL,
  phone_e164 TEXT NOT NULL,
  session_id TEXT NOT NULL,
  show_start_iso TEXT NOT NULL,
  call_sid TEXT,
  status TEXT NOT NULL,
  skip_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatches_reg_stage
  ON call_dispatches (registrant_id, stage);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatches_phone_show_stage
  ON call_dispatches (phone_e164, show_start_iso, stage);

CREATE TABLE IF NOT EXISTS dnc_phones (
  phone_e164 TEXT PRIMARY KEY,
  reason TEXT,
  source TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS call_records (
  call_sid TEXT PRIMARY KEY,
  registrant_id TEXT,
  lead_name TEXT,
  lead_email TEXT,
  lead_phone TEXT NOT NULL,
  flow TEXT NOT NULL,
  stage TEXT,
  session_id TEXT,
  session_label TEXT,
  show_start_iso TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  answered_by TEXT,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  twilio_price_usd REAL,
  estimated_ai_cost_usd REAL,
  estimated_total_cost_usd REAL,
  sms_link_sent INTEGER NOT NULL DEFAULT 0,
  sms_link_type TEXT,
  voicemail_left INTEGER NOT NULL DEFAULT 0,
  dnc_marked INTEGER NOT NULL DEFAULT 0,
  transcript TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_call_records_created
  ON call_records (created_at);
CREATE INDEX IF NOT EXISTS idx_call_records_session
  ON call_records (session_id, show_start_iso);
CREATE INDEX IF NOT EXISTS idx_call_records_phone
  ON call_records (lead_phone);

CREATE TABLE IF NOT EXISTS system_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
