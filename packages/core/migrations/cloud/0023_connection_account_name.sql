-- The Cloudflare account's display name (from /accounts), shown next to the account id. NULL for sessions made before this.
ALTER TABLE connections ADD COLUMN account_name TEXT;
