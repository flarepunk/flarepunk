import { mcpOauthConfig, type Env } from "../env.ts";
import { decryptToken, encryptToken } from "./crypto.ts";
import type { ReplacedRefreshToken } from "./identity.ts";
import { sha256Hex } from "../session-crypto.ts";

export type CfConnectionTokenError = "not_configured" | "not_found" | "revoked" | "decrypt_failed" | "refresh_failed" | "invalid_grant" | "no_agent_token";
export type CfConnectionRefresh = { accessToken: string; expiresIn: number | null } | { error: CfConnectionTokenError };

let warnedMissingKey = false;

/** Encrypts a rotated refresh token for `cf_connections.refresh_token_enc`; null (logged once) when the key is unusable. Never throws. */
export async function encryptRotatedRefreshToken(env: Env, refreshToken: string): Promise<string | null> {
  if (!env.TOKEN_ENCRYPTION_KEY) {
    if (!warnedMissingKey) {
      warnedMissingKey = true;
      console.error("cf_connection_refresh_token_not_persisted", "token_encryption_key_missing");
    }
    return null;
  }
  try {
    return await encryptToken(env.TOKEN_ENCRYPTION_KEY, refreshToken);
  } catch (error) {
    console.error("cf_connection_refresh_token_not_persisted", error instanceof Error ? error.message : "error");
    return null;
  }
}

/**
 * Exchanges the stored Cloudflare refresh token of one connection using the MCP OAuth client and persists the rotated token
 * (encrypted). Dashboard sessions keep their own token and are never written. Needs no session or cookie.
 */
export async function refreshCfConnection(env: Env, connectionId: string): Promise<CfConnectionRefresh> {
  const config = mcpOauthConfig(env);
  if (!config || !env.TOKEN_ENCRYPTION_KEY) return { error: "not_configured" };
  const row = await env.DB.prepare("SELECT refresh_token_enc, revoked_at, token_client FROM cf_connections WHERE id = ?")
    .bind(connectionId)
    .first<{ refresh_token_enc: string; revoked_at: string | null; token_client: string | null }>();
  if (!row) return { error: "not_found" };
  if (row.revoked_at) return { error: "revoked" };
  // 'none' = no MCP token yet; 'dashboard' = legacy dashboard token, never usable with the MCP client. NULL (pre-0016) is still tried.
  if (row.token_client === "none" || row.token_client === "dashboard") {
    console.log("cf_connection_no_agent_token");
    return { error: "no_agent_token" };
  }
  let refreshToken: string;
  try {
    refreshToken = await decryptToken(env.TOKEN_ENCRYPTION_KEY, row.refresh_token_enc);
  } catch {
    return { error: "decrypt_failed" };
  }

  const basic = config.tokenAuthMethod === "client_secret_basic";
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (basic) headers.authorization = `Basic ${btoa(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`)}`;
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken });
  if (!basic) {
    body.set("client_id", config.clientId);
    body.set("client_secret", config.clientSecret);
  }
  let response: Response;
  try {
    response = await fetch("https://dash.cloudflare.com/oauth2/token", { method: "POST", headers, body, signal: AbortSignal.timeout(15000) });
  } catch (error) {
    console.error("cf_connection_refresh_failed", error instanceof Error ? error.name : "error");
    return { error: "refresh_failed" };
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const accessToken = String(data.access_token ?? "");
  if (!response.ok || !accessToken) {
    const code = String(data.error ?? "");
    console.error("cf_connection_refresh_rejected", response.status, code);
    return { error: code === "invalid_grant" ? "invalid_grant" : "refresh_failed" };
  }
  const rotated = String(data.refresh_token ?? "");
  if (rotated && rotated !== refreshToken) {
    const encrypted = await encryptRotatedRefreshToken(env, rotated);
    if (encrypted) {
      const now = new Date().toISOString();
      await env.DB.prepare("UPDATE cf_connections SET refresh_token_enc = ?, token_client = 'mcp', updated_at = ? WHERE id = ?").bind(encrypted, now, connectionId).run();
    }
  }
  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0 ? data.expires_in : null;
  return { accessToken, expiresIn };
}

/**
 * Best-effort RFC 7009 revoke of a refresh token that a Connection upsert replaced. Only a token recorded as minted by the MCP
 * client is revoked (revoke needs the issuing client); NULL or 'dashboard' is skipped, and so is a token a dashboard session still
 * holds (matched by `connections.refresh_token_hash`; the token itself is sealed per session). Never throws; logs status and error code only.
 */
export async function revokeReplacedRefreshToken(env: Env, replaced: ReplacedRefreshToken, doFetch: (input: string, init: RequestInit) => Promise<Response> = fetch): Promise<void> {
  try {
    const config = mcpOauthConfig(env);
    if (!config) return;
    if (replaced.tokenClient !== "mcp") {
      console.error("cf_refresh_token_revoke_skipped", replaced.tokenClient ?? "token_client_unknown");
      return;
    }
    const held = await env.DB.prepare("SELECT 1 AS held FROM connections WHERE refresh_token_hash = ? LIMIT 1").bind(await sha256Hex(replaced.refreshToken)).first();
    if (held) {
      console.error("cf_refresh_token_revoke_skipped", "held_by_dashboard_session");
      return;
    }
    const basic = config.tokenAuthMethod === "client_secret_basic";
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    if (basic) headers.authorization = `Basic ${btoa(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`)}`;
    const body = new URLSearchParams({ token: replaced.refreshToken, token_type_hint: "refresh_token" });
    if (!basic) {
      body.set("client_id", config.clientId);
      body.set("client_secret", config.clientSecret);
    }
    const response = await doFetch("https://dash.cloudflare.com/oauth2/revoke", { method: "POST", headers, body, signal: AbortSignal.timeout(10000) });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      console.error("cf_refresh_token_revoke_failed", response.status, typeof data.error === "string" ? data.error : "");
    }
  } catch (error) {
    console.error("cf_refresh_token_revoke_failed", error instanceof Error ? error.name : "error");
  }
}

/** True when a Connection has at least one Project and no usable MCP token ('none' or revoked), so the agent must sign in again. */
export async function agentReconnectNeeded(db: D1Database, cfConnectionId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS needed FROM cf_connections c
       WHERE c.id = ? AND (c.token_client = 'none' OR c.revoked_at IS NOT NULL)
         AND EXISTS (SELECT 1 FROM projects p WHERE p.connection_id = c.id)`,
    )
    .bind(cfConnectionId)
    .first();
  return row !== null;
}
