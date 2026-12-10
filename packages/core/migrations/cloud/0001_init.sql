-- The cloud Worker's whole schema, in one baseline: operator data only. This Worker provisions a user's runtime, serves
-- two operator tables, takes feedback and relays MCP. It holds no user data, no grant and no session, so nothing here
-- describes a person's account, Projects or Cloudflare connection — those live in the user's own runtime D1.
--
-- `d1_migrations` is Wrangler's own ledger (`wrangler d1 migrations apply`), not created here.

-- Support Modal ("Send feedback") submissions. Every message is stored before the email is sent, so a failed send never
-- loses feedback. The person's address is the only thing about them that is kept: nothing else is collected, so there
-- are no account, connection, user-agent or name columns to fill. email_status: pending → sent | failed.
CREATE TABLE feedback (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('feature', 'support', 'bug', 'general')),
  message TEXT NOT NULL,
  user_email TEXT,
  project TEXT,
  page TEXT,
  viewport TEXT,
  email_status TEXT NOT NULL DEFAULT 'pending' CHECK (email_status IN ('pending', 'sent', 'failed')),
  email_message_id TEXT,
  email_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX feedback_created ON feedback (created_at);
CREATE INDEX feedback_status ON feedback (email_status);

-- The operator's billing key. `account_id` is a Cloudflare account id and deliberately has no foreign key: there is no
-- accounts table on this Worker, and a dangling reference would make every insert fail.
CREATE TABLE entitlements (
  account_id TEXT NOT NULL,
  pack TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, pack)
);

CREATE TABLE templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('free', 'premium')),
  created_at TEXT NOT NULL
);
