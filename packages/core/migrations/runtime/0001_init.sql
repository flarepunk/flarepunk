-- The runtime's whole schema, in one baseline: the runtime is greenfield, so there is no upgrade series to replay.
-- `schema_migrations` is not here: the migrator (apps/runtime/src/migrations.ts) creates its own ledger.
--
-- Everything the Worker reads today is in this file: the `/v1` operations the CLI uses, the dashboard's `/connect`
-- routes, the user's Cloudflare grant, OAuth clients/codes/tokens, members, settings, and the activity feed.
-- One installation is one org, so no table carries an org_id or a connection_id.
--
-- Project-level identity columns (Project names, Workers, previews, repo links, activity summaries) are sealed with
-- FIELD_KEY; the `*_hash` siblings are the keyed lookups (apps/runtime/src/seal.ts). The `/v1` operations write
-- `projects` and `project_resources` unsealed, as they did before the connect code was ported (scripts/boundary-rules.mjs
-- records that exemption).

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'production',
  primary_script TEXT,
  name_hash TEXT,
  primary_script_hash TEXT
);

CREATE UNIQUE INDEX projects_name_hash ON projects (name_hash);
CREATE INDEX projects_primary_script_hash ON projects (primary_script_hash);

CREATE TABLE project_resources (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  cloudflare_id TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE UNIQUE INDEX project_resources_cf ON project_resources (project_id, kind, cloudflare_id);
CREATE INDEX project_resources_project ON project_resources (project_id);

-- Managed previews of a Project's Worker. `worker`/`name`/`url` are sealed; `*_hash` is the lookup.
CREATE TABLE project_previews (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  worker TEXT NOT NULL,
  worker_hash TEXT,
  name TEXT NOT NULL,
  name_hash TEXT,
  cloudflare_id TEXT,
  url TEXT,
  last_deployment_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE UNIQUE INDEX project_previews_hash ON project_previews (worker_hash, name_hash);
CREATE INDEX project_previews_project ON project_previews (project_id);

-- One repo link per Project. The identity columns are sealed; there is no lookup hash because lookups go through the
-- Project.
CREATE TABLE project_repos (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  namespace TEXT,
  repo_name TEXT NOT NULL,
  repo_full_name TEXT NOT NULL,
  production_branch TEXT NOT NULL DEFAULT 'main',
  builds_connected INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

-- The installation's activity feed: one row per change, written by the dashboard routes, the MCP tools and the `/v1`
-- operations alike. `seq` is monotonic for the installation and is what `/connect/activity?since=` pages on; the
-- summary is sealed. `project_id` is nullable and has no foreign key, so a deleted Project's history survives with its
-- id cleared instead of vanishing.
CREATE TABLE activity (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  project_id TEXT,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'agent')),
  actor_account_id TEXT,
  actor_client_id TEXT,
  actor_label TEXT,
  event TEXT NOT NULL,
  tool TEXT,
  summary TEXT NOT NULL,
  payload TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX activity_project ON activity (project_id, seq);

CREATE TABLE members (
  subject TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('owner', 'operator', 'viewer')),
  created_at TEXT NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- The user's Cloudflare grant. A public OAuth client (no client_secret) with a rotating refresh token; both tokens are
-- sealed with FIELD_KEY.
CREATE TABLE grant (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cf_user_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  scopes TEXT NOT NULL,
  refresh_token_enc TEXT NOT NULL,
  access_token_enc TEXT,
  access_expires_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE access_tokens (
  token_hash TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Durable rate-limit counters. The runtime is on a public URL and holds the user's grant, so the auth endpoints need a
-- limit that survives an isolate restart. One row per counter; `reset_at` is epoch milliseconds. The daily cron deletes
-- rows past `reset_at` (apps/runtime/src/retention.ts).
CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

CREATE INDEX rate_limits_reset ON rate_limits (reset_at);
