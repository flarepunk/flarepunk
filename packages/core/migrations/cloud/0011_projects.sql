CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  connection_id TEXT NOT NULL REFERENCES cf_connections(id),
  name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('production', 'preview')),
  primary_script TEXT,
  created_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, name)
);

CREATE TABLE project_resources (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES cf_connections(id),
  kind TEXT NOT NULL,
  cloudflare_id TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (connection_id, kind, cloudflare_id)
);
CREATE INDEX project_resources_project ON project_resources (project_id);

CREATE TABLE activity (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  seq INTEGER NOT NULL,                           -- monotonic per org in Phase 1
  project_id TEXT,                                -- null for sign-in and other project-less events
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'agent')),
  actor_account_id TEXT,
  actor_client_id TEXT,                           -- registered OAuth client; the identity
  actor_label TEXT,                               -- client-supplied; untrusted display text
  event TEXT NOT NULL,                            -- tool.start | tool.end | tool.error | ui.<action>
  tool TEXT,
  summary TEXT NOT NULL,
  payload TEXT,                                   -- JSON changes[]
  created_at TEXT NOT NULL,
  UNIQUE (org_id, seq)
);
CREATE INDEX activity_project ON activity (project_id, seq);
