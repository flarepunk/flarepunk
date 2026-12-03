CREATE TABLE project_previews (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES cf_connections(id),
  worker TEXT NOT NULL,
  name TEXT NOT NULL,
  cloudflare_id TEXT,
  url TEXT,
  last_deployment_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, worker, name)
);
CREATE INDEX project_previews_project ON project_previews (project_id);
