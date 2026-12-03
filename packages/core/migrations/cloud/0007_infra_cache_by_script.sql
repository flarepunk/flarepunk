CREATE TABLE infra_cache_by_script (
  connection_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  script_name TEXT NOT NULL,
  map_fetched_at TEXT,
  health_fetched_at TEXT,
  refreshing_until TEXT,
  last_error_at TEXT,
  document_json TEXT,
  PRIMARY KEY (connection_id, script_name),
  FOREIGN KEY (connection_id) REFERENCES connections(id) ON DELETE CASCADE
);

INSERT INTO infra_cache_by_script (
  connection_id, account_id, script_name, map_fetched_at, health_fetched_at, refreshing_until, last_error_at, document_json
)
SELECT connection_id, account_id, script_name, map_fetched_at, health_fetched_at, refreshing_until, last_error_at, document_json
FROM infra_cache
WHERE script_name IS NOT NULL AND script_name != '';

DROP TABLE infra_cache;
ALTER TABLE infra_cache_by_script RENAME TO infra_cache;
