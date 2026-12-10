// The runtime's own OAuth server: MCP clients register here, the user authorizes through the dashboard, and the
// dashboard exchanges the code for a runtime bearer. Registration accepts only loopback redirects (RFC 8252 §7.3) plus
// an exact allowlist, so an attacker cannot register a redirect that sends a code to their own host.
//
// `/oauth/authorize` has two paths. Without a runtime bearer it renders a small page that hands the request to the
// dashboard's consent screen, which is the only place that holds a bearer. With a bearer (an agent or a script that
// already signed in) it issues the code directly, which is the pre-consent behaviour kept for non-browser callers.
import { authenticate } from "./auth.ts";
import { pkceS256, randomToken, sha256 } from "./crypto.ts";
import type { Env } from "./env.ts";
import { origins } from "./http.ts";
import { allow } from "./rate-limit.ts";

type ClientRow = { id: string; name: string; redirect_uris: string };
type AuthorizeRequest = { clientId: string; clientName: string; redirectUri: string; challenge: string; state: string };

const CODE_MS = 5 * 60 * 1000;
/** Dynamic registration is capped so the owner's D1 cannot be filled by anonymous clients. */
const MAX_CLIENTS = 50;
/** Loopback hosts RFC 8252 allows for a native client; `new URL` keeps the brackets on an IPv6 literal. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export async function oauthMetadata(request: Request, frontDoor: string | null = null): Promise<Response> {
  // An MCP client registered against the MCP Worker's own URL: the issuer and every endpoint it is told about must be
  // that public origin, or the client rejects the metadata it just fetched. Without a trusted front door the runtime
  // answers for its own origin, which is what the dashboard and self-hosted callers use.
  const origin = frontDoor ?? new URL(request.url).origin;
  const path = new URL(request.url).pathname;
  if (path === "/.well-known/oauth-protected-resource") {
    return Response.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
    });
  }
  return Response.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  });
}

export async function registerClient(request: Request, env: Env): Promise<Response> {
  if (!(await allow(env, "register", request))) return Response.json({ error: "rate_limited" }, { status: 429 });
  const body = (await request.json().catch(() => null)) as { client_name?: string; redirect_uris?: string[] } | null;
  const name = body?.client_name?.trim();
  const redirects = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
  const allowed = allowedRedirects(env);
  if (!name || redirects.length === 0 || redirects.some((uri) => typeof uri !== "string" || !allowedRedirect(uri, allowed))) {
    return Response.json({ error: "invalid_client_metadata" }, { status: 400 });
  }
  const id = randomToken();
  const now = new Date().toISOString();
  // The cap is part of the insert so two registrations racing cannot both take the last slot.
  const inserted = await env.DB.prepare(
    "INSERT INTO oauth_clients (id, name, redirect_uris, created_at) SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM oauth_clients) < ?",
  )
    .bind(id, name, JSON.stringify(redirects), now, MAX_CLIENTS)
    .run();
  if (Number(inserted.meta?.changes ?? 0) !== 1) return Response.json({ error: "too_many_clients" }, { status: 429 });
  return Response.json({ client_id: id, client_name: name, redirect_uris: redirects, token_endpoint_auth_method: "none" });
}

/** The identity step: no runtime bearer, so send the user to the dashboard, which holds one and shows the consent. */
export async function authorize(request: Request, env: Env): Promise<Response> {
  if (!(await allow(env, "authorize", request))) return Response.json({ error: "rate_limited" }, { status: 429 });
  const search = new URL(request.url).searchParams;
  const params = await authorizeRequest(search, env);
  if (params instanceof Response) return params;
  const identity = await authenticate(request, env);
  if (identity) return Response.redirect(await issueCode(env, params, identity.subject), 302);
  return consentPage(env, params, search, new URL(request.url).origin);
}

/**
 * The consent step: the dashboard has the bearer and the user's answer, so it posts the original OAuth parameters here
 * and gets back the client's redirect URL with the code on it. The code is bound to the PKCE challenge from the request.
 */
export async function approve(request: Request, env: Env): Promise<Response> {
  const identity = await authenticate(request, env);
  if (!identity) return Response.json({ error: "unauthorized" }, { status: 401 });
  if (!(await allow(env, "authorize", request, identity.subject))) {
    return Response.json({ error: "rate_limited" }, { status: 429 });
  }
  const params = await authorizeRequest(await readParams(request), env);
  if (params instanceof Response) return params;
  return Response.json({ redirect: await issueCode(env, params, identity.subject) });
}

export async function token(request: Request, env: Env): Promise<Response> {
  if (!(await allow(env, "token", request))) return Response.json({ error: "rate_limited" }, { status: 429 });
  const body = new URLSearchParams(await request.text());
  const grant = body.get("grant_type");
  if (grant === "authorization_code") return authorizationCode(body, env);
  if (grant === "refresh_token") return refresh(body, env);
  return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
}

/** Loopback redirects plus the exact allowlist in OAUTH_ALLOWED_REDIRECTS. No arbitrary https host. */
export function allowedRedirect(uri: string, allowed: readonly string[] = []): boolean {
  if (allowed.includes(uri)) return true;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" || url.username || url.password || url.hash) return false;
  if (!LOOPBACK_HOSTS.has(url.hostname)) return false;
  const port = Number(url.port);
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

export function allowedRedirects(env: Env): string[] {
  return (env.OAUTH_ALLOWED_REDIRECTS ?? "")
    .split(",")
    .map((uri) => uri.trim())
    .filter(Boolean);
}

async function authorizeRequest(params: URLSearchParams, env: Env): Promise<AuthorizeRequest | Response> {
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const challenge = params.get("code_challenge") ?? "";
  const state = params.get("state") ?? "";
  if (params.get("response_type") !== "code" || params.get("code_challenge_method") !== "S256" || !challenge || !state) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  const client = await clientRow(env, clientId);
  if (!client || !registered(client, redirectUri)) return Response.json({ error: "invalid_client" }, { status: 400 });
  return { clientId, clientName: client.name, redirectUri, challenge, state };
}

/** Stores only the sha256 of the code, and returns the client's redirect URL carrying it. */
async function issueCode(env: Env, params: AuthorizeRequest, subject: string): Promise<string> {
  const code = randomToken();
  const expires = new Date(Date.now() + CODE_MS).toISOString();
  await env.DB.prepare(
    "INSERT INTO oauth_codes (code_hash, client_id, subject, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(await sha256(code), params.clientId, subject, params.redirectUri, params.challenge, expires)
    .run();
  const target = new URL(params.redirectUri);
  target.searchParams.set("code", code);
  target.searchParams.set("state", params.state);
  return target.toString();
}

/**
 * The page a browser gets from `/oauth/authorize`. It carries the original OAuth parameters, the client name and the
 * redirect host to the dashboard's consent screen: the client name is what the user is being asked to trust, and the
 * redirect host is where the code will be sent.
 */
function consentPage(env: Env, params: AuthorizeRequest, search: URLSearchParams, runtime: string | null): Response {
  const dashboard = origins(env)[0];
  if (!dashboard) return Response.json({ error: "dashboard_not_configured" }, { status: 503 });
  const target = new URL("/oauth/consent", dashboard);
  target.searchParams.set("client_id", params.clientId);
  target.searchParams.set("client_name", params.clientName);
  target.searchParams.set("redirect_uri", params.redirectUri);
  target.searchParams.set("redirect_host", redirectHost(params.redirectUri));
  target.searchParams.set("code_challenge", params.challenge);
  target.searchParams.set("code_challenge_method", "S256");
  target.searchParams.set("response_type", "code");
  target.searchParams.set("state", params.state);
  // The dashboard compares this with the runtime URL it has stored, so the user approves the request on the backend
  // that will hold the grant — not on whichever runtime happened to send them here.
  if (runtime) target.searchParams.set("runtime", runtime);
  // `scope` is not enforced here, but the consent screen shows what the client asked for when it is present.
  const scope = search.get("scope");
  if (scope) target.searchParams.set("scope", scope);
  const href = escapeHtml(target.toString());
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${href}">
<title>Continue to Flarepunk</title>
</head>
<body>
<p><a href="${href}">Continue to Flarepunk to approve this connection</a></p>
</body>
</html>
`;
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'",
    },
  });
}

function redirectHost(redirectUri: string): string {
  try {
    return new URL(redirectUri).host;
  } catch {
    return "";
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** The dashboard posts JSON; a plain form post is accepted too, because that is what an OAuth client would send. */
async function readParams(request: Request): Promise<URLSearchParams> {
  const text = await request.text();
  if (!text) return new URLSearchParams();
  if ((request.headers.get("content-type") ?? "").includes("application/json")) {
    try {
      const body = JSON.parse(text) as unknown;
      if (!body || typeof body !== "object" || Array.isArray(body)) return new URLSearchParams();
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
        if (typeof value === "string") params.set(key, value);
      }
      return params;
    } catch {
      return new URLSearchParams();
    }
  }
  return new URLSearchParams(text);
}

async function authorizationCode(body: URLSearchParams, env: Env): Promise<Response> {
  const code = body.get("code") ?? "";
  const clientId = body.get("client_id") ?? "";
  const redirectUri = body.get("redirect_uri") ?? "";
  const verifier = body.get("code_verifier") ?? "";
  const row = await env.DB.prepare(
    "SELECT client_id, subject, redirect_uri, code_challenge, expires_at FROM oauth_codes WHERE code_hash = ?",
  )
    .bind(await sha256(code))
    .first<{ client_id: string; subject: string; redirect_uri: string; code_challenge: string; expires_at: string }>();
  if (!row || row.expires_at <= new Date().toISOString() || row.client_id !== clientId || row.redirect_uri !== redirectUri) {
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  }
  if ((await pkceS256(verifier)) !== row.code_challenge) return Response.json({ error: "invalid_grant" }, { status: 400 });
  await env.DB.prepare("DELETE FROM oauth_codes WHERE code_hash = ?").bind(await sha256(code)).run();
  return issue(env, row.subject, clientId);
}

async function refresh(body: URLSearchParams, env: Env): Promise<Response> {
  const refreshToken = body.get("refresh_token") ?? "";
  const clientId = body.get("client_id") ?? "";
  const row = await env.DB.prepare("SELECT client_id, subject, expires_at FROM refresh_tokens WHERE token_hash = ?")
    .bind(await sha256(refreshToken))
    .first<{ client_id: string; subject: string; expires_at: string }>();
  if (!row || row.expires_at <= new Date().toISOString() || row.client_id !== clientId) {
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  }
  await env.DB.prepare("DELETE FROM refresh_tokens WHERE token_hash = ?").bind(await sha256(refreshToken)).run();
  return issue(env, row.subject, clientId);
}

async function issue(env: Env, subject: string, clientId: string): Promise<Response> {
  const access = randomToken();
  const refreshToken = randomToken();
  const now = new Date();
  await env.DB.prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(access), subject, new Date(now.getTime() + 60 * 60 * 1000).toISOString(), now.toISOString())
    .run();
  await env.DB.prepare("INSERT INTO refresh_tokens (token_hash, client_id, subject, expires_at) VALUES (?, ?, ?, ?)")
    .bind(
      await sha256(refreshToken),
      clientId,
      subject,
      new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    )
    .run();
  return Response.json({
    access_token: access,
    refresh_token: refreshToken,
    token_type: "Bearer",
    expires_in: 3600,
  });
}

async function clientRow(env: Env, id: string): Promise<ClientRow | null> {
  return env.DB.prepare("SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ?").bind(id).first<ClientRow>();
}

function registered(client: ClientRow, redirectUri: string): boolean {
  const uris = JSON.parse(client.redirect_uris) as string[];
  return uris.includes(redirectUri);
}
