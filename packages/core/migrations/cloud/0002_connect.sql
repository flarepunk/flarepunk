CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  zone_name TEXT,
  device_code TEXT,
  refresh_token TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
