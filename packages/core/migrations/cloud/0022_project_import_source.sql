-- Where an imported Project came from ('runtime:<runtime project id>'); NULL for Projects made in cloud.
ALTER TABLE projects ADD COLUMN import_source TEXT;
CREATE UNIQUE INDEX projects_import_source ON projects (org_id, import_source) WHERE import_source IS NOT NULL;
