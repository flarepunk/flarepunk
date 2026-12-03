ALTER TABLE connections ADD COLUMN script_name TEXT;
ALTER TABLE connections ADD COLUMN code_verifier TEXT;
ALTER TABLE connections ADD COLUMN oauth_state TEXT;
ALTER TABLE connections ADD COLUMN state_expires_at TEXT;
