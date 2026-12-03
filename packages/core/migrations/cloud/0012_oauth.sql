CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE oauth_pending (          -- authorize request awaiting Cloudflare callback
  state_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL, client_state TEXT, cf_code_verifier TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, account_id TEXT NOT NULL,
  org_id TEXT NOT NULL, connection_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE TABLE access_tokens (
  token_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, account_id TEXT NOT NULL,
  org_id TEXT NOT NULL, connection_id TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE refresh_tokens (
  token_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, account_id TEXT NOT NULL,
  org_id TEXT NOT NULL, connection_id TEXT NOT NULL, expires_at TEXT NOT NULL, rotated_at TEXT
);
