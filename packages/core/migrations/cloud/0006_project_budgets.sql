CREATE TABLE IF NOT EXISTS project_budgets (
  account_id TEXT NOT NULL,
  script_name TEXT NOT NULL,
  mode TEXT NOT NULL,
  amount_usd INTEGER,
  updated_at TEXT NOT NULL,
  UNIQUE (account_id, script_name)
);
