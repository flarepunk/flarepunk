import type { Env } from "../env.ts";
import { refreshCfConnection, type CfConnectionTokenError } from "./connection-tokens.ts";
import type { McpIdentity } from "./tools.ts";

export type CfTokenOutcome =
  | { ok: true; token: string; cfAccountId: string; expiresIn: number | null }
  | { ok: false; kind: "not_found" | "owner_mismatch" | "reconnect" | "server" | "unavailable"; message: string };

const NOT_FOUND = "Connection not found";
const RECONNECT = "Reconnect required: sign in with Cloudflare again";
const SERVER = "Flarepunk could not use this Cloudflare connection; this has been logged";
const UNAVAILABLE = "Cloudflare unavailable, retry";

function refreshFailure(error: CfConnectionTokenError): CfTokenOutcome {
  switch (error) {
    case "revoked":
    case "invalid_grant":
    case "no_agent_token":
      return { ok: false, kind: "reconnect", message: RECONNECT };
    case "not_configured":
    case "decrypt_failed":
      console.error("cf_token_for_failed", error);
      return { ok: false, kind: "server", message: SERVER };
    case "refresh_failed":
      return { ok: false, kind: "unavailable", message: UNAVAILABLE };
    case "not_found":
      return { ok: false, kind: "not_found", message: NOT_FOUND };
  }
}

const MAX_TTL_MS = 50 * 60 * 1000;
const EXPIRY_MARGIN_SECONDS = 600;
const MAX_ENTRIES = 256;

/** Access tokens only, never refresh tokens. One entry per connection; `updatedAt` is the cf_connections.updated_at it was minted under. */
const tokenCache = new Map<string, { updatedAt: string; token: string; expiresIn: number | null; expiresAtMs: number }>();
let clock: () => number = () => Date.now();

/** Test hook: replaces the clock so TTL can be exercised without sleeping. Pass nothing to restore the real clock. */
export function setCfTokenClock(now?: () => number): void {
  clock = now ?? (() => Date.now());
}

/** Test hook: empties the cache. */
export function resetCfTokenCache(): void {
  tokenCache.clear();
}

/** Drops a connection's cached access token. Call when Cloudflare answers 401 with it; the next cfTokenFor refreshes once. */
export function dropCachedToken(connectionId: string): void {
  tokenCache.delete(connectionId);
}

/** TTL is min(50 min, expires_in - 600 s); an unknown or too-short lifetime is not cached. */
function cacheTtlMs(expiresIn: number | null): number {
  if (expiresIn === null) return 0;
  return Math.min(MAX_TTL_MS, (expiresIn - EXPIRY_MARGIN_SECONDS) * 1000);
}

function storeToken(connectionId: string, entry: { updatedAt: string; token: string; expiresIn: number | null }): void {
  const ttl = cacheTtlMs(entry.expiresIn);
  if (!(ttl > 0)) return;
  const now = clock();
  for (const [id, cached] of tokenCache) if (cached.expiresAtMs <= now) tokenCache.delete(id);
  if (!tokenCache.has(connectionId) && tokenCache.size >= MAX_ENTRIES) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  tokenCache.set(connectionId, { ...entry, expiresAtMs: now + ttl });
}

/**
 * The one way a tool obtains a Cloudflare access token for a Project. The connection must belong to the caller's account;
 * it never falls back to the token's own connection (fail closed).
 * The row is read on every call, so revocation applies at once. The access token is cached in this isolate under the
 * connection id and the row's updated_at (a reconnect or rotation misses). A refresh failure drops the entry.
 */
export async function cfTokenFor(env: Env, identity: McpIdentity, project: { connection_id: string }): Promise<CfTokenOutcome> {
  const row = await env.DB.prepare("SELECT owner_account_id, cf_account_id, revoked_at, updated_at FROM cf_connections WHERE id = ?")
    .bind(project.connection_id)
    .first<{ owner_account_id: string; cf_account_id: string; revoked_at: string | null; updated_at: string }>();
  if (!row) {
    dropCachedToken(project.connection_id);
    return { ok: false, kind: "not_found", message: NOT_FOUND };
  }
  if (row.owner_account_id !== identity.accountId) {
    return { ok: false, kind: "owner_mismatch", message: "This Project uses another member's Cloudflare connection. Only that member can run Cloudflare tools on it." };
  }
  if (row.revoked_at) {
    dropCachedToken(project.connection_id);
    return refreshFailure("revoked");
  }
  const cached = tokenCache.get(project.connection_id);
  if (cached && cached.updatedAt === row.updated_at && cached.expiresAtMs > clock()) {
    return { ok: true, token: cached.token, cfAccountId: row.cf_account_id, expiresIn: cached.expiresIn };
  }
  dropCachedToken(project.connection_id);
  const refreshed = await refreshCfConnection(env, project.connection_id);
  if ("error" in refreshed) return refreshFailure(refreshed.error);
  console.log("cf_token_expires_in", refreshed.expiresIn);
  // A rotated refresh token bumps updated_at, so key the entry by the value the next call will read.
  const after = await env.DB.prepare("SELECT updated_at FROM cf_connections WHERE id = ?")
    .bind(project.connection_id)
    .first<{ updated_at: string }>();
  if (after) storeToken(project.connection_id, { updatedAt: after.updated_at, token: refreshed.accessToken, expiresIn: refreshed.expiresIn });
  return { ok: true, token: refreshed.accessToken, cfAccountId: row.cf_account_id, expiresIn: refreshed.expiresIn };
}
