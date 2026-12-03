CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE entitlements (
  account_id TEXT NOT NULL,
  pack TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, pack),
  FOREIGN KEY (account_id) REFERENCES accounts(id)
);

CREATE TABLE templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('free', 'premium')),
  created_at TEXT NOT NULL
);

CREATE TABLE ai_consents (
  account_id TEXT PRIMARY KEY,
  granted_at TEXT NOT NULL,
  FOREIGN KEY (account_id) REFERENCES accounts(id)
);
