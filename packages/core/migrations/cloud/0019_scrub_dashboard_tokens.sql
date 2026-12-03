-- cf_connections.refresh_token_enc is MCP-only from now on. Dashboard-client tokens stored here are never read again;
-- the dashboard session keeps its own copy in connections.refresh_token. 'none' = no MCP token yet.
UPDATE cf_connections SET refresh_token_enc = '', token_client = 'none', scopes = '' WHERE token_client = 'dashboard';
