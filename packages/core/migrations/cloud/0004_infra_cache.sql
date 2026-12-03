CREATE TABLE IF NOT EXISTS infra_cache (
  connection_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  script_name TEXT NOT NULL,
  map_fetched_at TEXT,
  health_fetched_at TEXT,
  refreshing_until TEXT,
  last_error_at TEXT,
  document_json TEXT,
  FOREIGN KEY (connection_id) REFERENCES connections(id) ON DELETE CASCADE
);
