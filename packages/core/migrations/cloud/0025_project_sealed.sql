-- Privacy: project-level fields are sealed with keys derived from TOKEN_ENCRYPTION_KEY (apps/cloud/src/project-crypto.ts).
-- Sealed in place: projects.name/primary_script, project_resources.label, project_previews.worker/name/url,
-- project_repos.namespace/repo_name/repo_full_name/production_branch, activity.summary, cf_connections.cf_account_name.
-- Lookups move to keyed HMAC columns. The old plaintext UNIQUE constraints stay (sealed values never collide) and
-- these indexes take over uniqueness. Existing rows are sealed by the daily job (sealLegacyProjectData); until then
-- readers pass plaintext through and lookups also match the legacy plaintext column.
ALTER TABLE projects ADD COLUMN name_hash TEXT;
ALTER TABLE projects ADD COLUMN primary_script_hash TEXT;
CREATE UNIQUE INDEX projects_org_name_hash ON projects (org_id, name_hash);
CREATE INDEX projects_org_primary_script_hash ON projects (org_id, primary_script_hash);

ALTER TABLE project_previews ADD COLUMN worker_hash TEXT;
ALTER TABLE project_previews ADD COLUMN name_hash TEXT;
CREATE UNIQUE INDEX project_previews_hash ON project_previews (connection_id, worker_hash, name_hash);

-- infra_cache.script_name now holds a session-keyed HMAC of the Worker name; old rows are only a cache.
DELETE FROM infra_cache;
