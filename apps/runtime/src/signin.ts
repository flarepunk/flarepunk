// Returning sign-in: the runtime performs the PKCE exchange itself as the public client, so the browser never
// holds a Cloudflare token. The rotated refresh token is persisted before the access token is used, and the
// runtime bearer the browser gets lives in memory only.
import { bearerToken } from "./auth.ts";
import { cloudflareUserId } from "./cloudflare.ts";
import { randomToken, sha256 } from "./crypto.ts";
import type { Env } from "./env.ts";
import { updateGrantTokens } from "./grant.ts";
import { json } from "./http.ts";
import { allow } from "./rate-limit.ts";

const TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const BEARER_MS = 60 * 60 * 1000;

export type RuntimeToken = { token: string; expiresAt: string };

export async function issueRuntimeToken(env: Env, subject: string): Promise<RuntimeToken> {
  const token = randomToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + BEARER_MS).toISOString();
  await env.DB.prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(token), subject, expiresAt, now.toISOString())
    .run();
  return { token, expiresAt };
}

export async function exchange(request: Request, env: Env, origin: string | null): Promise<Response> {
  if (!(await allow(env, "exchange", request))) return json({ error: "rate_limited" }, 429, origin);
  const clientId = env.OAUTH_CLIENT_ID;
  if (!clientId) return json({ error: "oauth_not_configured" }, 503, origin);
  const body = await readJson(request);
  const code = text(body.code);
  const codeVerifier = text(body.codeVerifier);
  const redirectUri = text(body.redirectUri);
  if (!code || !codeVerifier || !redirectUri) return json({ error: "invalid_input" }, 400, origin);

  const token = await tokenRequest({
    grant_type: "authorization_code",
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    client_id: clientId,
  });
  if (!token) return json({ error: "exchange_failed" }, 401, origin);

  const userId = await cloudflareUserId(token.accessToken).catch(() => null);
  if (!userId) return json({ error: "cloudflare_request_failed" }, 502, origin);
  const subject = `cf:${userId}`;
  const member = await env.DB.prepare("SELECT role FROM members WHERE subject = ?").bind(subject).first<{ role: string }>();
  if (member?.role !== "owner") return json({ error: "not_owner" }, 403, origin);

  // Persist the rotated refresh token before the access token is used for anything.
  if (token.refreshToken) {
    await updateGrantTokens(env, env.FIELD_KEY, {
      refreshToken: token.refreshToken,
      accessToken: token.accessToken,
      accessExpiresAt: token.accessExpiresAt,
    });
  }
  await env.DB.prepare("DELETE FROM settings WHERE key = 'reconnect_required'").run();
  const issued = await issueRuntimeToken(env, subject);
  return json({ token: issued.token, expiresAt: issued.expiresAt, subject }, 200, origin);
}

export async function renew(request: Request, env: Env, origin: string | null): Promise<Response> {
  const bearer = bearerToken(request);
  if (!bearer) return json({ error: "unauthorized" }, 401, origin);
  const hash = await sha256(bearer);
  const row = await env.DB.prepare("SELECT subject, expires_at FROM access_tokens WHERE token_hash = ?")
    .bind(hash)
    .first<{ subject: string; expires_at: string }>();
  if (!row || row.expires_at <= new Date().toISOString()) return json({ error: "unauthorized" }, 401, origin);
  // Limited per IP and per subject: the bearer is already known here, so one session cannot renew in a tight loop.
  if (!(await allow(env, "renew", request, row.subject))) return json({ error: "rate_limited" }, 429, origin);
  await env.DB.prepare("DELETE FROM access_tokens WHERE token_hash = ?").bind(hash).run();
  const issued = await issueRuntimeToken(env, row.subject);
  return json({ token: issued.token, expiresAt: issued.expiresAt }, 200, origin);
}

type TokenResult = { accessToken: string; refreshToken: string; accessExpiresAt: string };

/** POSTs to the token endpoint as the public client: client_id in the body, never a client_secret. */
async function tokenRequest(params: Record<string, string>): Promise<TokenResult | null> {
  const body = new URLSearchParams(params);
  let response: Response;
  try {
    response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    console.error("oauth_exchange_failed");
    return null;
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const accessToken = String(data.access_token ?? "");
  if (!response.ok || !accessToken) {
    console.error("oauth_exchange_rejected", response.status, String(data.error ?? ""));
    return null;
  }
  const expiresIn = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 3600;
  return {
    accessToken,
    refreshToken: String(data.refresh_token ?? ""),
    accessExpiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = (await request.json()) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) return {};
    return body as Record<string, unknown>;
  } catch {
    return {};
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
