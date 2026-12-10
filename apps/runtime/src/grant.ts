// The user's Cloudflare grant. A public OAuth client (no client_secret) with a rotating refresh token.
//
// Cloudflare rotates the refresh token on every refresh, and reusing an old one after the ~30-60 s grace window
// revokes the whole chain. So exactly one caller refreshes at a time (D1 lease on settings.grant_refresh_lock),
// the rotated refresh token is persisted before the access token is returned or used, and `invalid_grant` is
// final: set reconnect_required and never retry with the old token.
import { randomToken } from "./crypto.ts";
import type { Env } from "./env.ts";
import { GRANT_ACCESS_TOKEN, GRANT_REFRESH_TOKEN, openField, sealField } from "./seal.ts";

const TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const LEASE_MS = 30_000;
const EXPIRY_MARGIN_MS = 60_000;
const POLL_ATTEMPTS = 20;
const POLL_MS = 50;

export type GrantRow = {
  cf_user_id: string;
  account_id: string;
  scopes: string;
  refresh_token_enc: string;
  access_token_enc: string | null;
  access_expires_at: string | null;
  updated_at: string;
};

export type GrantTokens = { refreshToken: string; accessToken: string; accessExpiresAt: string };
export type SealedGrantTokens = { refreshTokenEnc: string; accessTokenEnc: string };
export type AccessTokenOptions = { force?: boolean; fieldKey?: string };

export async function cloudflareAccessToken(env: Env, options: AccessTokenOptions = {}): Promise<string> {
  const fieldKey = options.fieldKey ?? env.FIELD_KEY;
  const row = await grantRow(env);
  if (!row) throw new Error("reconnect_required");
  if (await reconnectRequired(env)) throw new Error("reconnect_required");
  if (!options.force) {
    const cached = await cachedAccessToken(row, fieldKey);
    if (cached) return cached;
  }

  const acquired = await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES ('grant_refresh_lock', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE json_extract(settings.value, '$.expires') < ?",
  )
    .bind(JSON.stringify({ owner: randomToken(), expires: Date.now() + LEASE_MS }), Date.now())
    .run();
  if (Number(acquired.meta?.changes ?? 0) !== 1) return waitForToken(env, fieldKey);

  // Another holder may have rotated the grant between our read and our lease acquisition.
  const current = await grantRow(env);
  if (!current) throw new Error("reconnect_required");
  if (!options.force) {
    const cached = await cachedAccessToken(current, fieldKey);
    if (cached) return cached;
  }
  return refreshOnce(env, current, fieldKey);
}

/** Seals the refresh and access token with the field key; /install passes the key explicitly because the secret
 *  is not visible in `env` until the next request. */
export async function sealGrantTokens(fieldKey: string | undefined, tokens: GrantTokens): Promise<SealedGrantTokens> {
  const [refreshTokenEnc, accessTokenEnc] = await Promise.all([
    sealField(fieldKey, GRANT_REFRESH_TOKEN, tokens.refreshToken),
    sealField(fieldKey, GRANT_ACCESS_TOKEN, tokens.accessToken),
  ]);
  return { refreshTokenEnc, accessTokenEnc };
}

/** Persists a rotated grant (used by /auth/exchange). The caller must await this before using the access token. */
export async function updateGrantTokens(env: Env, fieldKey: string | undefined, tokens: GrantTokens): Promise<void> {
  const sealed = await sealGrantTokens(fieldKey, tokens);
  await env.DB.prepare(
    "UPDATE grant SET refresh_token_enc = ?, access_token_enc = ?, access_expires_at = ?, updated_at = ? WHERE id = 1",
  )
    .bind(sealed.refreshTokenEnc, sealed.accessTokenEnc, tokens.accessExpiresAt, new Date().toISOString())
    .run();
}

export async function grantRow(env: Env): Promise<GrantRow | null> {
  try {
    return await env.DB.prepare(
      "SELECT cf_user_id, account_id, scopes, refresh_token_enc, access_token_enc, access_expires_at, updated_at FROM grant WHERE id = 1",
    ).first<GrantRow>();
  } catch {
    return null;
  }
}

async function refreshOnce(env: Env, row: GrantRow, fieldKey: string | undefined): Promise<string> {
  const clientId = env.OAUTH_CLIENT_ID;
  if (!clientId) throw new Error("oauth_not_configured");
  const refreshToken = await openField(fieldKey, GRANT_REFRESH_TOKEN, row.refresh_token_enc);
  if (!refreshToken) {
    await setReconnectRequired(env);
    throw new Error("reconnect_required");
  }
  // Public client: grant_type, refresh_token and client_id only. A client_secret here would be a credential at rest.
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
  });
  let response: Response;
  try {
    response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    console.error("oauth_refresh_failed");
    throw new Error("grant_refresh_failed");
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const accessToken = String(data.access_token ?? "");
  if (!response.ok || !accessToken) {
    const errorCode = String(data.error ?? "");
    console.error("oauth_refresh_rejected", response.status, errorCode);
    if (errorCode === "invalid_grant") {
      await setReconnectRequired(env);
      await releaseLease(env);
      throw new Error("reconnect_required");
    }
    await releaseLease(env);
    throw new Error("grant_refresh_failed");
  }

  const expiresIn = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 3600;
  const rotated = String(data.refresh_token ?? "") || refreshToken;
  const accessExpiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
  // Persist before use: the rotated refresh token must be durable before this access token is handed to anyone.
  await updateGrantTokens(env, fieldKey, { refreshToken: rotated, accessToken, accessExpiresAt });
  return accessToken;
}

async function waitForToken(env: Env, fieldKey: string | undefined): Promise<string> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    if (await reconnectRequired(env)) throw new Error("reconnect_required");
    const row = await grantRow(env);
    if (!row) throw new Error("reconnect_required");
    const cached = await cachedAccessToken(row, fieldKey);
    if (cached) return cached;
  }
  throw new Error("grant_refresh_busy");
}

async function cachedAccessToken(row: GrantRow, fieldKey: string | undefined): Promise<string | null> {
  if (!row.access_token_enc || !row.access_expires_at) return null;
  if (Date.parse(row.access_expires_at) - EXPIRY_MARGIN_MS <= Date.now()) return null;
  return openField(fieldKey, GRANT_ACCESS_TOKEN, row.access_token_enc);
}

async function reconnectRequired(env: Env): Promise<boolean> {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'reconnect_required'").first<{ value: string }>();
    return row?.value === "1";
  } catch {
    return false;
  }
}

export async function setReconnectRequired(env: Env): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES ('reconnect_required', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run();
}

async function releaseLease(env: Env): Promise<void> {
  await env.DB.prepare("UPDATE settings SET value = ? WHERE key = 'grant_refresh_lock'")
    .bind(JSON.stringify({ owner: "", expires: 0 }))
    .run();
}
