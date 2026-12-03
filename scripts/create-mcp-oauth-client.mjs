#!/usr/bin/env node
// Creates the hosted-MCP Cloudflare OAuth client (private by default; this script never makes it public).
//
//   MCP_CLIENT_URI=https://mcp.example.com node scripts/create-mcp-oauth-client.mjs            dry run: prints the request body, sends nothing
//   MCP_CLIENT_URI=https://mcp.example.com CF_API_TOKEN=... CF_ACCOUNT_ID=... node scripts/create-mcp-oauth-client.mjs --apply
//
// MCP_CLIENT_URI is the public origin of your hosted MCP (your apps/cloud deploy). The redirect is <origin>/oauth/callback.
//
// The token needs the "OAuth Clients Write" permission. With a token set, the script also reads Cloudflare's
// scope catalog and drops any scope it does not list, printing what it dropped. offline_access is the exception:
// the catalog omits it, but the API accepts it and Cloudflare only returns a refresh token when it is registered
// AND the client has the refresh_token grant. So it is always kept.
//
// The client secret is a long "cfoc_..." string shown once. Set SECRET_OUT=/path/outside/repo to write it to a
// file (mode 600); otherwise it is printed alone on its own line with its length, so a truncated copy is obvious.
import { readFileSync, writeFileSync } from "node:fs";

const apply = process.argv.includes("--apply");
const token = process.env.CF_API_TOKEN;
const accountId = process.env.CF_ACCOUNT_ID;
const clientUri = process.env.MCP_CLIENT_URI?.replace(/\/+$/, "");
if (!clientUri || !/^https:\/\//.test(clientUri)) {
  console.error("Set MCP_CLIENT_URI to your hosted MCP origin, e.g. MCP_CLIENT_URI=https://mcp.example.com");
  process.exit(1);
}
const redirectUris = [`${clientUri}/oauth/callback`, ...(process.env.EXTRA_REDIRECT_URIS?.split(",").filter(Boolean) ?? [])];
const api = "https://api.cloudflare.com/client/v4";

const wrangler = JSON.parse(readFileSync(new URL("../apps/cloud/wrangler.json", import.meta.url), "utf8"));
let scopes = String(wrangler.vars.OAUTH_SCOPES).split(/\s+/).filter(Boolean);

if (token) {
  const catalog = await call("GET", "/oauth/scopes");
  const listed = new Set((catalog.result ?? []).map((scope) => scope.id ?? scope.name));
  // offline_access is accepted by the API but missing from the catalog, and it is required for a refresh token.
  const KEEP = new Set(["offline_access"]);
  const dropped = scopes.filter((scope) => !listed.has(scope) && !KEEP.has(scope));
  scopes = scopes.filter((scope) => listed.has(scope) || KEEP.has(scope));
  if (dropped.length) console.error(`Not in Cloudflare's scope catalog, dropped: ${dropped.join(", ")}`);
} else {
  console.error("No CF_API_TOKEN: scopes are NOT checked against Cloudflare's catalog (offline_access is missing from the catalog but is kept).");
}

const body = {
  client_name: process.env.MCP_CLIENT_NAME ?? "Flarepunk MCP",
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  // Our server-side code (mcpOauthConfig) requires a client secret and defaults to client_secret_post.
  token_endpoint_auth_method: "client_secret_post",
  redirect_uris: redirectUris,
  scopes,
  client_uri: clientUri,
};

console.log(JSON.stringify(body, null, 2));
console.error(`\n${scopes.length} scopes, ${redirectUris.length} redirect URI(s). ${apply ? "" : "Dry run: nothing sent. Re-run with --apply."}`);
if (!apply) process.exit(0);
if (!token || !accountId) {
  console.error("--apply needs CF_API_TOKEN and CF_ACCOUNT_ID.");
  process.exit(1);
}

const created = await call("POST", `/accounts/${encodeURIComponent(accountId)}/oauth_clients`, body);
const result = created.result ?? {};
console.error("\nCreated. Visibility stays private. Save these now:");
console.error(`  MCP_OAUTH_CLIENT_ID     = ${result.client_id ?? result.id ?? "(see response)"}`);
const secret = result.client_secret;
if (!secret) {
  console.error("  MCP_OAUTH_CLIENT_SECRET: not returned; rotate the secret in the dashboard.");
} else if (process.env.SECRET_OUT) {
  writeFileSync(process.env.SECRET_OUT, `${secret}\n`, { mode: 0o600 });
  console.error(`  MCP_OAUTH_CLIENT_SECRET written to ${process.env.SECRET_OUT} (${secret.length} chars). Shown once: set it as a Worker secret.`);
} else {
  console.error(`  MCP_OAUTH_CLIENT_SECRET (${secret.length} chars, starts "${secret.slice(0, 5)}"). Copy the WHOLE next line:\n`);
  console.error(secret);
  console.error(`\n  Check your copy is ${secret.length} chars. Shown once: set it as a Worker secret.`);
}
console.error("\nThe TXT record for domain verification is shown on the client's page in the dashboard (Manage Account > OAuth clients).");

async function call(method, path, payload) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success === false) {
    console.error(`Cloudflare ${method} ${path} -> ${response.status}`, JSON.stringify(data.errors ?? data));
    process.exit(1);
  }
  return data;
}
