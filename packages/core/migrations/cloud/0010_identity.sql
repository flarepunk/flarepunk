ALTER TABLE accounts ADD COLUMN cf_user_id TEXT;
CREATE UNIQUE INDEX accounts_cf_user ON accounts (cf_user_id) WHERE cf_user_id IS NOT NULL;
ALTER TABLE accounts ADD COLUMN updated_at TEXT;

CREATE TABLE organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE memberships (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  role TEXT NOT NULL CHECK (role IN ('owner')),   -- widened when members ship
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, account_id)
);

-- the grant: one per (CF user, CF account); NOT the dashboard session row
CREATE TABLE cf_connections (
  id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES accounts(id),
  cf_user_id TEXT NOT NULL,
  cf_account_id TEXT NOT NULL,
  cf_account_name TEXT,
  refresh_token_enc TEXT NOT NULL,                -- AES-GCM, key in Worker secret
  scopes TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (cf_user_id, cf_account_id)
);

ALTER TABLE connections ADD COLUMN cf_connection_id TEXT REFERENCES cf_connections(id);
