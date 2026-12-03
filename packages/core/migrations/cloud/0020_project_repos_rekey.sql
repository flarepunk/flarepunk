-- Mappable rows: the session is linked to a Connection, whose owner has a personal org.
-- 1. Create a Project for each mapped Worker that has none (decision 15). A name clash is skipped by OR IGNORE;
--    that row then finds no Project below and is dropped (and counted beforehand).
INSERT OR IGNORE INTO projects (id, org_id, connection_id, name, mode, primary_script, created_by_account_id, created_at, updated_at)
SELECT lower(hex(randomblob(16))), o.id, c.id, r.script_name, 'production', r.script_name, c.owner_account_id, r.created_at, r.updated_at
  FROM project_repos r
  JOIN connections s ON s.id = r.connection_id
  JOIN cf_connections c ON c.id = s.cf_connection_id
  JOIN organizations o ON o.personal_for_account_id = c.owner_account_id
 WHERE NOT EXISTS (
   SELECT 1 FROM projects p JOIN cf_connections pc ON pc.id = p.connection_id
    WHERE p.org_id = o.id AND p.primary_script = r.script_name AND pc.cf_account_id = c.cf_account_id);

CREATE TABLE project_repos_v2 (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  namespace TEXT,
  repo_name TEXT NOT NULL,
  repo_full_name TEXT NOT NULL,
  production_branch TEXT NOT NULL DEFAULT 'main',
  builds_connected INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id)
);

-- 2. Copy each mapped row onto every sibling Project (decision 16). Newest row wins on duplicates (decision 11):
--    OR IGNORE on UNIQUE (project_id) keeps the first row inserted per Project.
INSERT OR IGNORE INTO project_repos_v2
  (id, org_id, project_id, provider, namespace, repo_name, repo_full_name, production_branch, builds_connected, created_at, updated_at)
SELECT lower(hex(randomblob(16))), o.id, p.id, r.provider, r.namespace, r.repo_name, r.repo_full_name, r.production_branch, r.builds_connected, r.created_at, r.updated_at
  FROM project_repos r
  JOIN connections s ON s.id = r.connection_id
  JOIN cf_connections c ON c.id = s.cf_connection_id
  JOIN organizations o ON o.personal_for_account_id = c.owner_account_id
  JOIN projects p ON p.org_id = o.id AND p.primary_script = r.script_name
  JOIN cf_connections pc ON pc.id = p.connection_id AND pc.cf_account_id = c.cf_account_id
 ORDER BY r.updated_at DESC;

DROP TABLE project_repos;
ALTER TABLE project_repos_v2 RENAME TO project_repos;
