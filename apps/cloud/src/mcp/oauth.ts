import { cfGet } from "../cf.ts";
import { mcpOauthConfig, type Env, type McpOAuthConfig } from "../env.ts";
import { decryptToken, encryptToken } from "./crypto.ts";
import { openField, sealField } from "../project-crypto.ts";

const SEAL_CF_VERIFIER = "oauth_pending.cf_code_verifier";
import { revokeReplacedRefreshToken } from "./connection-tokens.ts";
import { IdentityError, newId, signInWithCloudflare, type CfFetch, type CfTokens } from "./identity.ts";

/**
 * Flarepunk's own OAuth authorization server for MCP clients. Cloudflare is only the identity provider:
 * every token handed to an MCP client is minted here, opaque, and stored as a SHA-256 hash.
 */

export type OAuthDeps = {
  /** Used only for the Cloudflare token exchange. Injected so tests never touch the network. */
  fetch: (input: string, init: RequestInit) => Promise<Response>;
  cfFetch: CfFetch;
};

const CF_AUTH_URL = "https://dash.cloudflare.com/oauth2/auth";
const CF_TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const PENDING_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PKCE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const UNSAFE_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:", "about:"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const defaultDeps: OAuthDeps = {
  fetch: (input, init) => fetch(input, init),
  cfFetch: cfGet,
};

const OAUTH_PATHS = new Set([
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/oauth/register",
  "/oauth/authorize",
  "/oauth/callback",
  "/oauth/token",
]);

/** Returns null when the request is not an OAuth route so the caller can fall through. */
export async function handleOAuth(request: Request, env: Env, deps: OAuthDeps = defaultDeps): Promise<Response | null> {
  const url = new URL(request.url);
  if (!OAUTH_PATHS.has(url.pathname)) return null;
  const { method } = request;
  const path = url.pathname;
  if (method === "GET" && path === "/.well-known/oauth-authorization-server") return authorizationServerMetadata(url);
  if (method === "GET" && path === "/.well-known/oauth-protected-resource") return protectedResourceMetadata(url);
  if (method === "POST" && path === "/oauth/register") return register(request, env);
  if (method === "POST" && path === "/oauth/token") return token(request, env);
  if (path === "/oauth/authorize" && method === "GET") return authorize(url, env);
  if (path === "/oauth/callback" && method === "GET") return callback(url, env, deps);
  if (path === "/oauth/callback" && method === "POST") return pickChoice(request, env, deps);
  return null;
}

// ---- helpers ----

function oauthError(status: number, error: string, description: string): Response {
  return Response.json({ error, error_description: description }, { status, headers: { "cache-control": "no-store", pragma: "no-cache" } });
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function pkceChallenge(verifier: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

function redirectTo(location: string): Response {
  return new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
}

function clientRedirect(redirectUri: string, params: Record<string, string | null | undefined>): Response {
  const target = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value) target.searchParams.set(key, value);
  return redirectTo(target.toString());
}

function changes(result: D1Result): number {
  return result.meta?.changes ?? 0;
}

function isExpired(iso: string): boolean {
  return !(Date.parse(iso) > Date.now());
}

function isoIn(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

async function readParams(request: Request): Promise<URLSearchParams> {
  return new URLSearchParams(await request.text());
}

function validRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2000) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.hash || UNSAFE_SCHEMES.has(parsed.protocol)) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") return LOOPBACK_HOSTS.has(parsed.hostname);
  return true; // native-app custom scheme such as cursor://
}

// ---- well-known documents ----

function authorizationServerMetadata(url: URL): Response {
  const issuer = url.origin;
  return Response.json({
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  });
}

function protectedResourceMetadata(url: URL): Response {
  return Response.json({
    resource: `${url.origin}/mcp`,
    authorization_servers: [url.origin],
    bearer_methods_supported: ["header"],
  });
}

// ---- POST /oauth/register ----

async function register(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return oauthError(400, "invalid_client_metadata", "body must be JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return oauthError(400, "invalid_client_metadata", "body must be a JSON object");
  const { client_name: rawName, redirect_uris: redirectUris } = body as Record<string, unknown>;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 10 || !redirectUris.every(validRedirectUri)) {
    return oauthError(400, "invalid_redirect_uri", "redirect_uris must be 1-10 https, loopback http or app-scheme URIs without fragments");
  }
  const name = typeof rawName === "string" && rawName.trim() ? rawName.trim().slice(0, 100) : "MCP client";
  const clientId = newId();
  const createdAt = new Date().toISOString();
  await env.DB.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)")
    .bind(clientId, name, JSON.stringify(redirectUris), createdAt)
    .run();
  return Response.json(
    {
      client_id: clientId,
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: Math.floor(Date.parse(createdAt) / 1000),
    },
    { status: 201, headers: { "cache-control": "no-store" } },
  );
}

type ClientRow = { id: string; redirect_uris: string };

async function findClient(env: Env, clientId: string): Promise<{ id: string; redirectUris: string[] } | null> {
  if (!clientId) return null;
  const row = await env.DB.prepare("SELECT id, redirect_uris FROM oauth_clients WHERE id = ?").bind(clientId).first<ClientRow>();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.redirect_uris) as unknown;
    return { id: row.id, redirectUris: Array.isArray(parsed) ? parsed.filter((uri): uri is string => typeof uri === "string") : [] };
  } catch {
    return null;
  }
}

// ---- GET /oauth/authorize ----

async function authorize(url: URL, env: Env): Promise<Response> {
  const config = mcpOauthConfig(env);
  if (!config) return oauthError(503, "server_error", "MCP OAuth is not configured");
  const params = url.searchParams;
  // Until client and redirect URI are validated we must not redirect anywhere.
  const client = await findClient(env, params.get("client_id") ?? "");
  if (!client) return oauthError(400, "invalid_client", "unknown client_id");
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!client.redirectUris.includes(redirectUri)) return oauthError(400, "invalid_request", "redirect_uri does not match a registered URI");
  const clientState = params.get("state");
  const fail = (error: string, description: string) =>
    clientRedirect(redirectUri, { error, error_description: description, state: clientState });
  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "response_type must be code");
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !PKCE_CHALLENGE.test(challenge)) {
    return fail("invalid_request", "a valid S256 code_challenge is required");
  }

  const state = randomToken();
  const cfVerifier = randomToken(48);
  await env.DB.prepare(
    `INSERT INTO oauth_pending (state_hash, client_id, redirect_uri, code_challenge, client_state, cf_code_verifier, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(await sha256Hex(state), client.id, redirectUri, challenge, clientState, await sealField(env.TOKEN_ENCRYPTION_KEY, SEAL_CF_VERIFIER, cfVerifier), isoIn(PENDING_TTL_MS))
    .run();

  const target = new URL(CF_AUTH_URL);
  target.searchParams.set("response_type", "code");
  target.searchParams.set("client_id", config.clientId);
  target.searchParams.set("redirect_uri", config.redirectUri);
  target.searchParams.set("scope", config.scopes);
  target.searchParams.set("state", state);
  target.searchParams.set("code_challenge", await pkceChallenge(cfVerifier));
  target.searchParams.set("code_challenge_method", "S256");
  return redirectTo(target.toString());
}

// ---- /oauth/callback ----

type PendingRow = {
  state_hash: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  client_state: string | null;
  cf_code_verifier: string;
  cf_tokens_enc: string | null;
  signed_account_id: string | null;
  signed_connection_id: string | null;
  expires_at: string;
};

/** Loads a pending row; an expired row is deleted and treated as missing. */
async function loadPending(env: Env, state: string): Promise<PendingRow | null> {
  if (!state) return null;
  const hash = await sha256Hex(state);
  const row = await env.DB.prepare("SELECT * FROM oauth_pending WHERE state_hash = ?").bind(hash).first<PendingRow>();
  if (!row) return null;
  if (isExpired(row.expires_at)) {
    await env.DB.prepare("DELETE FROM oauth_pending WHERE state_hash = ?").bind(hash).run();
    return null;
  }
  return row;
}

async function deletePending(env: Env, row: PendingRow): Promise<number> {
  return changes(await env.DB.prepare("DELETE FROM oauth_pending WHERE state_hash = ?").bind(row.state_hash).run());
}

function pendingFailure(row: PendingRow, error: string, description: string): Response {
  return clientRedirect(row.redirect_uri, { error, error_description: description, state: row.client_state });
}

/** One line, control characters and newlines as spaces, at most 200 chars; for logs only, never for a redirect. */
function logSafe(value: string | null | undefined): string {
  return (value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").slice(0, 200);
}

const invalidState = () => oauthError(400, "invalid_request", "unknown or expired state; restart the sign-in from your MCP client");

async function callback(url: URL, env: Env, deps: OAuthDeps): Promise<Response> {
  const config = mcpOauthConfig(env);
  if (!config) return oauthError(503, "server_error", "MCP OAuth is not configured");
  const state = url.searchParams.get("state") ?? "";
  const pending = await loadPending(env, state);
  if (!pending) return invalidState();
  if (url.searchParams.get("error")) {
    await deletePending(env, pending);
    console.error("mcp_oauth_cloudflare_rejected", url.searchParams.get("error"), logSafe(url.searchParams.get("error_description")));
    return pendingFailure(pending, "access_denied", "Cloudflare sign-in was not completed");
  }
  const code = url.searchParams.get("code") ?? "";
  // Once the Cloudflare code is exchanged the row holds encrypted tokens; a replayed callback must not reuse it.
  if (!code || pending.cf_tokens_enc || pending.signed_account_id) return invalidState();

  const exchanged = await exchangeCloudflareCode(config, code, await openField(env.TOKEN_ENCRYPTION_KEY, SEAL_CF_VERIFIER, pending.cf_code_verifier), deps);
  if ("error" in exchanged) {
    await deletePending(env, pending);
    return pendingFailure(pending, "server_error", exchanged.error);
  }
  const tokens = exchanged.tokens;

  let accountIds: { id: string; name: string }[];
  try {
    const response = await deps.cfFetch<{ result?: { id?: unknown; name?: unknown }[] }>(tokens.accessToken, "/accounts");
    accountIds = (response.result ?? [])
      .filter((account): account is { id: string; name: unknown } => typeof account.id === "string")
      .map((account) => ({ id: account.id, name: typeof account.name === "string" ? account.name : account.id }));
  } catch {
    await deletePending(env, pending);
    return pendingFailure(pending, "server_error", "could not list Cloudflare accounts");
  }
  if (accountIds.length === 0) {
    await deletePending(env, pending);
    return pendingFailure(pending, "access_denied", "this Cloudflare user has no accounts");
  }
  if (accountIds.length === 1) return finish(env, pending, state, tokens, accountIds[0]!.id, deps);

  // Several accounts: park the encrypted tokens on the pending row and let the user choose. We never guess.
  const sealed = await encryptToken(env.TOKEN_ENCRYPTION_KEY, JSON.stringify(tokens));
  await env.DB.prepare("UPDATE oauth_pending SET cf_tokens_enc = ? WHERE state_hash = ?").bind(sealed, pending.state_hash).run();
  return accountPicker(state, accountIds);
}

/** Picker submit. The state field is the capability; the parked tokens come from the pending row, never from the form. */
async function pickAccount(request: Request, env: Env, deps: OAuthDeps): Promise<Response> {
  if (!mcpOauthConfig(env)) return oauthError(503, "server_error", "MCP OAuth is not configured");
  const form = await readParams(request);
  const pending = await loadPending(env, form.get("state") ?? "");
  const cfAccountId = form.get("cf_account_id") ?? "";
  if (!pending || !pending.cf_tokens_enc || !cfAccountId) return invalidState();
  let tokens: CfTokens;
  try {
    tokens = JSON.parse(await decryptToken(env.TOKEN_ENCRYPTION_KEY, pending.cf_tokens_enc)) as CfTokens;
  } catch {
    await deletePending(env, pending);
    return pendingFailure(pending, "server_error", "sign-in state could not be restored");
  }
  return finish(env, pending, form.get("state") ?? "", tokens, cfAccountId, deps);
}

/** The picker submit is either an account choice (`cf_account_id`) or an org choice (`org_id`); the state field is the capability for both. */
async function pickChoice(request: Request, env: Env, deps: OAuthDeps): Promise<Response> {
  const form = await readParams(request.clone());
  if (form.has("org_id")) return pickOrg(form, env);
  return pickAccount(request, env, deps);
}

type OrgChoice = { id: string; name: string; role: string };

/** Signs in without claiming the pending row, then mints at once (one org) or parks the signed identity and shows the org picker. */
async function finish(env: Env, pending: PendingRow, state: string, tokens: CfTokens, cfAccountId: string, deps: OAuthDeps): Promise<Response> {
  try {
    const identity = await signInWithCloudflare(env, tokens, cfAccountId, deps.cfFetch);
    const orgs = await listOrgChoices(env, identity.accountId);
    if (orgs.length > 1) {
      if (identity.replaced) await revokeReplacedRefreshToken(env, identity.replaced, deps.fetch);
      const parked = changes(
        await env.DB.prepare(
          "UPDATE oauth_pending SET cf_tokens_enc = NULL, signed_account_id = ?, signed_connection_id = ? WHERE state_hash = ?",
        )
          .bind(identity.accountId, identity.connectionId, pending.state_hash)
          .run(),
      );
      if (parked !== 1) return invalidState();
      return orgPicker(state, orgs);
    }
    const minted = await mintCode(env, pending, { accountId: identity.accountId, orgId: identity.orgId, connectionId: identity.connectionId });
    if (identity.replaced) await revokeReplacedRefreshToken(env, identity.replaced, deps.fetch);
    return minted;
  } catch (error) {
    await deletePending(env, pending);
    console.error("mcp_oauth_signin_failed", error instanceof Error ? error.name : "error");
    if (error instanceof IdentityError) return pendingFailure(pending, "access_denied", error.message);
    return pendingFailure(pending, "server_error", "sign-in failed");
  }
}

/** Personal org first, then by name. */
async function listOrgChoices(env: Env, accountId: string): Promise<OrgChoice[]> {
  const rows = await env.DB.prepare(
    `SELECT o.id, o.name, m.role FROM memberships m JOIN organizations o ON o.id = m.org_id
     WHERE m.account_id = ? ORDER BY (o.personal_for_account_id = m.account_id) DESC, o.name, o.id`,
  )
    .bind(accountId)
    .all<OrgChoice>();
  return rows.results ?? [];
}

/** Claims the pending row (so two submissions cannot both mint) and issues the code. */
async function mintCode(env: Env, pending: PendingRow, grant: { accountId: string; orgId: string; connectionId: string }): Promise<Response> {
  if ((await deletePending(env, pending)) !== 1) return invalidState();
  const code = randomToken();
  await env.DB.prepare(
    `INSERT INTO oauth_codes (code_hash, client_id, account_id, org_id, connection_id, redirect_uri, code_challenge, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(await sha256Hex(code), pending.client_id, grant.accountId, grant.orgId, grant.connectionId, pending.redirect_uri, pending.code_challenge, isoIn(CODE_TTL_MS))
    .run();
  return clientRedirect(pending.redirect_uri, { code, state: pending.client_state });
}

/** Org picker submit. The signed identity comes from the pending row, never from the form. */
async function pickOrg(form: URLSearchParams, env: Env): Promise<Response> {
  if (!mcpOauthConfig(env)) return oauthError(503, "server_error", "MCP OAuth is not configured");
  const pending = await loadPending(env, form.get("state") ?? "");
  const orgId = form.get("org_id") ?? "";
  if (!pending || !pending.signed_account_id || !pending.signed_connection_id || !orgId) return invalidState();
  const member = await env.DB.prepare("SELECT 1 AS ok FROM memberships WHERE org_id = ? AND account_id = ?")
    .bind(orgId, pending.signed_account_id)
    .first();
  if (!member) return invalidState();
  try {
    return await mintCode(env, pending, { accountId: pending.signed_account_id, orgId, connectionId: pending.signed_connection_id });
  } catch (error) {
    console.error("mcp_oauth_signin_failed", error instanceof Error ? error.name : "error");
    return pendingFailure(pending, "server_error", "sign-in failed");
  }
}

async function exchangeCloudflareCode(
  config: McpOAuthConfig,
  code: string,
  verifier: string,
  deps: OAuthDeps,
): Promise<{ tokens: CfTokens } | { error: string }> {
  const basic = config.tokenAuthMethod === "client_secret_basic";
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: config.redirectUri, code_verifier: verifier });
  if (basic) {
    headers.authorization = `Basic ${btoa(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`)}`;
  } else {
    body.set("client_id", config.clientId);
    body.set("client_secret", config.clientSecret);
  }
  let response: Response;
  try {
    response = await deps.fetch(CF_TOKEN_URL, { method: "POST", headers, body, signal: AbortSignal.timeout(10000) });
  } catch {
    return { error: "Cloudflare token exchange failed" };
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  const refreshToken = typeof data.refresh_token === "string" ? data.refresh_token : "";
  if (!response.ok || !accessToken) {
    console.error(
      "mcp_oauth_cloudflare_exchange_failed",
      response.status,
      typeof data.error === "string" ? data.error : "",
      logSafe(typeof data.error_description === "string" ? data.error_description : ""),
    );
    return { error: "Cloudflare token exchange failed" };
  }
  if (!refreshToken) {
    console.error("mcp_oauth_cloudflare_no_refresh_token");
    return { error: "Cloudflare did not return a refresh token; the client must be allowed the offline_access scope" };
  }
  return { tokens: { accessToken, refreshToken, scopes: typeof data.scope === "string" && data.scope ? data.scope : config.scopes } };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

/** Server-rendered, script-free account picker. */
function accountPicker(state: string, accounts: { id: string; name: string }[]): Response {
  const options = accounts
    .map(
      (account) =>
        `<li><button type="submit" name="cf_account_id" value="${escapeHtml(account.id)}">${escapeHtml(account.name)}</button></li>`,
    )
    .join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Choose a Cloudflare account</title><style>body{font:16px system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem}ul{list-style:none;padding:0}li{margin:.5rem 0}button{width:100%;padding:.75rem;font:inherit;text-align:left}</style></head><body><h1>Choose a Cloudflare account</h1><p>Flarepunk will act on the account you pick.</p><form method="post" action="/oauth/callback"><input type="hidden" name="state" value="${escapeHtml(state)}"><ul>${options}</ul></form></body></html>`;
  return htmlPage(html);
}

function htmlPage(html: string): Response {
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    },
  });
}

/** Server-rendered, script-free org picker; the personal org comes first. */
function orgPicker(state: string, orgs: OrgChoice[]): Response {
  const options = orgs
    .map(
      (org) =>
        `<li><button type="submit" name="org_id" value="${escapeHtml(org.id)}">${escapeHtml(org.name)} (${escapeHtml(org.role)})</button></li>`,
    )
    .join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Choose an organization</title><style>body{font:16px system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem}ul{list-style:none;padding:0}li{margin:.5rem 0}button{width:100%;padding:.75rem;font:inherit;text-align:left}</style></head><body><h1>Choose an organization</h1><p>This connection will work on the organization you pick.</p><form method="post" action="/oauth/callback"><input type="hidden" name="state" value="${escapeHtml(state)}"><ul>${options}</ul></form></body></html>`;
  return htmlPage(html);
}

// ---- POST /oauth/token ----

type Grant = { client_id: string; account_id: string; org_id: string; connection_id: string };

async function token(request: Request, env: Env): Promise<Response> {
  const params = await readParams(request);
  const grantType = params.get("grant_type");
  if (grantType === "authorization_code") return codeGrant(params, env);
  if (grantType === "refresh_token") return refreshGrant(params, env);
  return oauthError(400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
}

async function codeGrant(params: URLSearchParams, env: Env): Promise<Response> {
  const code = params.get("code") ?? "";
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const verifier = params.get("code_verifier") ?? "";
  if (!code || !clientId || !redirectUri) return oauthError(400, "invalid_request", "code, client_id and redirect_uri are required");
  if (!(await findClient(env, clientId))) return oauthError(401, "invalid_client", "unknown client_id");
  if (!PKCE_VERIFIER.test(verifier)) return oauthError(400, "invalid_request", "code_verifier is missing or malformed");

  const hash = await sha256Hex(code);
  const row = await env.DB.prepare(
    "SELECT client_id, account_id, org_id, connection_id, redirect_uri, code_challenge, expires_at FROM oauth_codes WHERE code_hash = ?",
  )
    .bind(hash)
    .first<Grant & { redirect_uri: string; code_challenge: string; expires_at: string }>();
  if (!row) return oauthError(400, "invalid_grant", "authorization code is invalid, expired or already used");
  // Delete-on-use: a code is spent by the first attempt, whether or not the rest of the checks pass.
  if (changes(await env.DB.prepare("DELETE FROM oauth_codes WHERE code_hash = ?").bind(hash).run()) !== 1) {
    return oauthError(400, "invalid_grant", "authorization code is invalid, expired or already used");
  }
  if (isExpired(row.expires_at)) return oauthError(400, "invalid_grant", "authorization code is invalid, expired or already used");
  if (row.client_id !== clientId) return oauthError(400, "invalid_grant", "authorization code was issued to a different client");
  if (row.redirect_uri !== redirectUri) return oauthError(400, "invalid_grant", "redirect_uri does not match the authorization request");
  if ((await pkceChallenge(verifier)) !== row.code_challenge) return oauthError(400, "invalid_grant", "code_verifier does not match the code_challenge");
  if (!(await connectionActive(env, row.connection_id))) return oauthError(400, "invalid_grant", "the Cloudflare connection was revoked");
  return issueTokens(env, row, newId());
}

async function refreshGrant(params: URLSearchParams, env: Env): Promise<Response> {
  const presented = params.get("refresh_token") ?? "";
  const clientId = params.get("client_id") ?? "";
  if (!presented || !clientId) return oauthError(400, "invalid_request", "refresh_token and client_id are required");
  const hash = await sha256Hex(presented);
  const row = await env.DB.prepare(
    "SELECT client_id, account_id, org_id, connection_id, family_id, expires_at, rotated_at FROM refresh_tokens WHERE token_hash = ?",
  )
    .bind(hash)
    .first<Grant & { family_id: string; expires_at: string; rotated_at: string | null }>();
  const invalid = () => oauthError(400, "invalid_grant", "refresh token is invalid, expired or revoked");
  if (!row || row.client_id !== clientId) return invalid();
  if (row.rotated_at) {
    await revokeFamily(env, row.family_id);
    return invalid();
  }
  if (isExpired(row.expires_at)) return invalid();
  // Removed from the org: the family is dead even if the token delete on removal missed a row.
  const member = await env.DB.prepare("SELECT 1 AS ok FROM memberships WHERE org_id = ? AND account_id = ?").bind(row.org_id, row.account_id).first();
  if (!member) {
    await revokeFamily(env, row.family_id);
    return invalid();
  }
  const claimed = changes(
    await env.DB.prepare("UPDATE refresh_tokens SET rotated_at = ? WHERE token_hash = ? AND rotated_at IS NULL")
      .bind(new Date().toISOString(), hash)
      .run(),
  );
  if (claimed !== 1) {
    // A concurrent submission already rotated it: treat the loser as reuse.
    await revokeFamily(env, row.family_id);
    return invalid();
  }
  if (!(await connectionActive(env, row.connection_id))) return invalid();
  return issueTokens(env, row, row.family_id);
}

/** Deletes every token minted from one authorization-code grant; other sessions for the same client and account are untouched. */
async function revokeFamily(env: Env, familyId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM access_tokens WHERE family_id = ?").bind(familyId),
    env.DB.prepare("DELETE FROM refresh_tokens WHERE family_id = ?").bind(familyId),
  ]);
}

async function connectionActive(env: Env, connectionId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT revoked_at FROM cf_connections WHERE id = ?").bind(connectionId).first<{ revoked_at: string | null }>();
  return Boolean(row) && row!.revoked_at === null;
}

async function issueTokens(env: Env, grant: Grant, familyId: string): Promise<Response> {
  const accessToken = randomToken();
  const refreshToken = randomToken();
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO access_tokens (token_hash, client_id, account_id, org_id, connection_id, expires_at, created_at, family_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(await sha256Hex(accessToken), grant.client_id, grant.account_id, grant.org_id, grant.connection_id, isoIn(ACCESS_TTL_MS), now, familyId),
    env.DB.prepare(
      `INSERT INTO refresh_tokens (token_hash, client_id, account_id, org_id, connection_id, expires_at, rotated_at, family_id)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).bind(await sha256Hex(refreshToken), grant.client_id, grant.account_id, grant.org_id, grant.connection_id, isoIn(REFRESH_TTL_MS), familyId),
  ]);
  return Response.json(
    { access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refreshToken },
    { headers: { "cache-control": "no-store", pragma: "no-cache" } },
  );
}
