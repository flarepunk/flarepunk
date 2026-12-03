CREATE TABLE IF NOT EXISTS project_repos (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  script_name TEXT NOT NULL,
  provider TEXT NOT NULL,
  namespace TEXT,
  repo_name TEXT NOT NULL,
  repo_full_name TEXT NOT NULL,
  production_branch TEXT NOT NULL DEFAULT 'main',
  builds_connected INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, script_name)
);
