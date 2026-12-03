export type Env = {
  DB: D1Database;
  PROJECT_LIVE: DurableObjectNamespace;
  CLOUD_ADMIN_TOKEN?: string;
  OAUTH_CLIENT_ID?: string;
  OAUTH_CLIENT_SECRET?: string;
  OAUTH_REDIRECT_URI?: string;
  OAUTH_TOKEN_AUTH_METHOD?: string;
  OAUTH_SCOPES?: string;
  DASHBOARD_ORIGIN?: string;
  TOKEN_ENCRYPTION_KEY?: string;
  MCP_OAUTH_REDIRECT_URI?: string;
  MCP_OAUTH_CLIENT_ID?: string;
  MCP_OAUTH_CLIENT_SECRET?: string;
  MCP_OAUTH_TOKEN_AUTH_METHOD?: string;
  // Cloudflare Email Service binding for the Support Modal. Optional so local/test configs without it still boot.
  SUPPORT_EMAIL?: SendEmail;
  SUPPORT_EMAIL_TO?: string;
  SUPPORT_EMAIL_FROM?: string;
};

export type OAuthConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string;
  dashboardOrigin: string;
  tokenAuthMethod: "client_secret_basic" | "client_secret_post";
};

// OAUTH_SCOPES (wrangler.json) and this fallback are additive. Existing grants must reconnect after the list changes.
const DEFAULT_SCOPES = [
  "account-settings.read",
  "user-details.read",
  "zone.read",
  "d1.read",
  "d1.write",
  "queues.read",
  "queues.write",
  "workers-kv-storage.read",
  "workers-kv-storage.write",
  "workers-routes.read",
  "workers-scripts.metadata_read",
  "workers-scripts.read",
  "workers-scripts.write",
  "workers-scripts.edit",
  // Product-level Admin. Editor (workers-scripts.edit) cannot create or delete Workers.
  "workers-scripts.admin",
  "workers-tail.read",
  "workers-observability.read",
  // GraphQL analytics: Durable Objects metrics, Analytics Engine query, Browser Run usage, Workers AI usage.
  "analytics.read",
  "workers-r2.read",
  "workers-r2.write",
  // Operator allowed AI Gateway Read/Write on the client. Not aig.run.
  "aig.read",
  "aig.write",
  "ai.read",
  "ai.write",
  "vectorize.read",
  "vectorize.write",
  // Hyperdrive. Catalog ids are query-cache.*, not hyperdrive.*.
  "query-cache.read",
  "query-cache.write",
  "images.read",
  "images.write",
  "pipelines.read",
  "pipelines.write",
  "browser-rendering.read",
  "browser-rendering.write",
  "email-sending.read",
  "email-sending.write",
  "email-routing-address.read",
  "email-routing-address.write",
  "email-routing-rule.read",
  "email-routing-rule.write",
  "dns.read",
  "dns.write",
  "zone-settings.read",
  // Operator confirmed the OAuth client already allows these.
  "zone-settings.write",
  "bot-management.read",
  "bot-management.write",
  // Operator confirmed the OAuth client already allows managed-ruleset read/write.
  "zone-waf.read",
  "zone-waf.write",
  "account-rulesets.read",
  "account-rulesets.write",
  // Canonical host is zone Single Redirects. Confirmed 2026 against GET /client/v4/oauth/scopes:
  // Dynamic URL Redirects Read/Write. Not account-rulesets or zone-waf.
  "dynamic-redirect.read",
  "dynamic-redirect.write",
  "access-app.read",
  // Confirmed 2026 against GET /client/v4/oauth/scopes on the real OAuth client: artifacts.read, artifacts.write,
  // workers-ci.read, workers-ci.write. Not artifacts.edit or workers-builds.edit, which were earlier guesses.
  "artifacts.read",
  "artifacts.write",
  "workers-ci.read",
  "workers-ci.write",
  "offline_access",
].join(" ");

// Add a scope id on the client first, then OAUTH_SCOPES, then reconnect. workers-scripts.edit is
// dashboard Workers Edit. Requesting an id the client does not allow fails every login with
// invalid_scope. Catalog-confirmed (live GET /client/v4/oauth/scopes): d1.read/write,
// workers-kv-storage.read/write, workers-r2.read/write, queues.read/write, vectorize.read/write,
// aig.read/write, ai.read/write, query-cache.read/write (Hyperdrive), images.read/write,
// pipelines.read/write, browser-rendering.read/write, email-sending.read/write, analytics.read
// (Durable Objects metrics, Analytics Engine query, Browser Run + Workers AI usage),
// workers-scripts.read/write + workers-tail.read (Workflows — there is no workflows.* id),
// email-routing-address/rule.read/write (Email Routing), dns.read/write (DNS records). See ISOLATION_SCOPES in provision.ts.

export function oauthConfig(env: Env): OAuthConfig | null {
  if (!env.OAUTH_CLIENT_ID || !env.OAUTH_CLIENT_SECRET) return null;
  return {
    clientId: env.OAUTH_CLIENT_ID,
    clientSecret: env.OAUTH_CLIENT_SECRET,
    redirectUri: env.OAUTH_REDIRECT_URI || "http://localhost:5173/cloud/v1/connect/callback",
    scopes: env.OAUTH_SCOPES || DEFAULT_SCOPES,
    dashboardOrigin: (env.DASHBOARD_ORIGIN || "http://localhost:5173").replace(/\/$/, ""),
    // Cloudflare registers each OAuth client with one token auth method; the real client is client_secret_post.
    tokenAuthMethod: (env.OAUTH_TOKEN_AUTH_METHOD === "client_secret_basic" ? "client_secret_basic" : "client_secret_post") as
      "client_secret_basic" | "client_secret_post",
  };
}

export type McpOAuthConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string;
  tokenAuthMethod: "client_secret_basic" | "client_secret_post";
};

/** The MCP server's own Cloudflare OAuth client. Never falls back to the dashboard's OAUTH_CLIENT_* pair. */
export function mcpOauthConfig(env: Env): McpOAuthConfig | null {
  if (!env.MCP_OAUTH_CLIENT_ID || !env.MCP_OAUTH_CLIENT_SECRET || !env.MCP_OAUTH_REDIRECT_URI) return null;
  return {
    clientId: env.MCP_OAUTH_CLIENT_ID,
    clientSecret: env.MCP_OAUTH_CLIENT_SECRET,
    redirectUri: env.MCP_OAUTH_REDIRECT_URI,
    scopes: env.OAUTH_SCOPES || DEFAULT_SCOPES,
    tokenAuthMethod: env.MCP_OAUTH_TOKEN_AUTH_METHOD === "client_secret_basic" ? "client_secret_basic" : "client_secret_post",
  };
}
