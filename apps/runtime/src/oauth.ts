import { pkceS256, randomToken, sha256 } from "./crypto.ts";
import type { Env } from "./env.ts";
import { authenticate } from "./auth.ts";

type ClientRow = { id: string; redirect_uris: string };

export async function oauthMetadata(request: Request): Promise<Response> {
  const origin = new URL(request.url).origin;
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
  const body = (await request.json()) as { client_name?: string; redirect_uris?: string[] };
  const name = body.client_name?.trim();
  const redirects = body.redirect_uris ?? [];
  if (!name || redirects.length === 0 || redirects.some((uri) => !allowedRedirect(uri))) {
    return Response.json({ error: "invalid_client_metadata" }, { status: 400 });
  }
  const id = randomToken();
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, name, JSON.stringify(redirects), now)
    .run();
  return Response.json({ client_id: id, client_name: name, redirect_uris: redirects, token_endpoint_auth_method: "none" });
}

export async function authorize(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const clientId = url.searchParams.get("client_id") ?? "";
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const challenge = url.searchParams.get("code_challenge") ?? "";
  const method = url.searchParams.get("code_challenge_method");
  const state = url.searchParams.get("state");
  const responseType = url.searchParams.get("response_type");
  if (responseType !== "code" || method !== "S256" || !challenge || !state) {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  const client = await clientRow(env, clientId);
  if (!client || !registered(client, redirectUri)) return Response.json({ error: "invalid_client" }, { status: 400 });
  const identity = await authenticate(request, env);
  if (!identity) return Response.json({ error: "unauthorized" }, { status: 401 });
  const code = randomToken();
  const expires = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  await env.DB.prepare(
    "INSERT INTO oauth_codes (code_hash, client_id, subject, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(await sha256(code), clientId, identity.subject, redirectUri, challenge, expires)
    .run();
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  target.searchParams.set("state", state);
  return Response.redirect(target.toString(), 302);
}

export async function token(request: Request, env: Env): Promise<Response> {
  const body = new URLSearchParams(await request.text());
  const grant = body.get("grant_type");
  if (grant === "authorization_code") return authorizationCode(body, env);
  if (grant === "refresh_token") return refresh(body, env);
  return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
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
  return env.DB.prepare("SELECT id, redirect_uris FROM oauth_clients WHERE id = ?").bind(id).first<ClientRow>();
}

function registered(client: ClientRow, redirectUri: string): boolean {
  const uris = JSON.parse(client.redirect_uris) as string[];
  return uris.includes(redirectUri);
}

function allowedRedirect(uri: string): boolean {
  try {
    const url = new URL(uri);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}
