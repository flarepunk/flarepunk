-- Widen memberships.role. SQLite cannot alter a CHECK, so rebuild. Nothing references memberships.
CREATE TABLE memberships_v2 (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  invited_by_account_id TEXT REFERENCES accounts(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, account_id)
);
INSERT INTO memberships_v2 (org_id, account_id, role, created_at)
  SELECT org_id, account_id, role, created_at FROM memberships;
DROP TABLE memberships;
ALTER TABLE memberships_v2 RENAME TO memberships;
CREATE INDEX memberships_account ON memberships (account_id);

-- Copy-link invites. Only the token hash is stored.
CREATE TABLE org_invites (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  email TEXT NOT NULL,                          -- lowercased; the invitee must sign in with this email
  role TEXT NOT NULL CHECK (role IN ('member')),
  token_hash TEXT NOT NULL UNIQUE,              -- sha256 hex of the link token
  invited_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  accepted_account_id TEXT REFERENCES accounts(id),
  revoked_at TEXT
);
CREATE INDEX org_invites_org ON org_invites (org_id, created_at);

-- The dashboard session's chosen org; NULL means the personal org.
ALTER TABLE connections ADD COLUMN active_org_id TEXT REFERENCES organizations(id);

-- MCP consent: who signed in, parked while they pick an org.
ALTER TABLE oauth_pending ADD COLUMN signed_account_id TEXT;
ALTER TABLE oauth_pending ADD COLUMN signed_connection_id TEXT;
