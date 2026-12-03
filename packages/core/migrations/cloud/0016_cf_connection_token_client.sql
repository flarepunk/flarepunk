-- Which Cloudflare OAuth client minted cf_connections.refresh_token_enc: 'mcp' or 'dashboard'.
-- NULL on rows that predate this column (unknown), so a revoke of the replaced token is skipped for them.
ALTER TABLE cf_connections ADD COLUMN token_client TEXT;
