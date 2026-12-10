// The dashboard's connection state inside the runtime: the grant row plus a few `settings` keys. One installation is
// one connection, so there is no session cookie, no `connections` row and no organization — the identity came from
// `authenticate` in index.ts before the router ran, and the Cloudflare token comes from the runtime's own grant.
import type { Env } from "../env.ts";
import { cloudflareAccessToken, grantRow } from "../grant.ts";
import { F, openField } from "./fields.ts";

/** The subset of the cloud `connections` row the ported connect modules read. `id` is the installation marker. */
export type Row = {
  id: string;
  account_id: string | null;
  account_name: string | null;
  script_name: string | null;
};

/** The primary Worker the dashboard is looking at. Null until one is selected. */
export const SELECTED_SCRIPT = "selected_script";
/** The Cloudflare account's display name, read once from the API and kept here. Sealed like other labels. */
export const ACCOUNT_NAME = "account_name";
/** One outstanding WebSocket ticket: `<sha256 hex>:<expires at ISO>`. */
export const WS_TICKET = "ws_ticket";

const ROW_KEYS = ["installation_id", SELECTED_SCRIPT, ACCOUNT_NAME];

export async function readSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function writeSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, value)
    .run();
}

export async function clearSetting(env: Env, key: string): Promise<void> {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

/** The install marker: written to `settings` by /install, with the provisioner's var as the fallback. */
export async function installationId(env: Env): Promise<string> {
  return (await readSetting(env, "installation_id")) || env.INSTALLATION_ID || "installation";
}

/** The connection row, or null when no grant exists (never installed, or the grant was dropped). */
export async function connectRow(env: Env): Promise<Row | null> {
  const grant = await grantRow(env);
  if (!grant) return null;
  const rows = await env.DB.prepare(`SELECT key, value FROM settings WHERE key IN (${ROW_KEYS.map(() => "?").join(",")})`)
    .bind(...ROW_KEYS)
    .all<{ key: string; value: string }>();
  const settings = new Map((rows.results ?? []).map((row) => [row.key, row.value]));
  return {
    id: settings.get("installation_id") || env.INSTALLATION_ID || "installation",
    account_id: grant.account_id,
    // The cached name is sealed at rest like other labels; a value this key cannot open reads as unknown.
    account_name: await openField(env.FIELD_KEY, F.accountName, settings.get(ACCOUNT_NAME) ?? null),
    script_name: settings.get(SELECTED_SCRIPT) ?? null,
  };
}

export type OpenGrant = { token: string; row: Row };

/**
 * The Cloudflare token for every `/connect/*` route that calls the API. Returns a Response instead of throwing so each
 * handler keeps the cloud shape `if (open instanceof Response) return open`.
 */
export async function openGrant(env: Env): Promise<OpenGrant | Response> {
  const row = await connectRow(env);
  if (!row || !row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  let token: string;
  try {
    token = await cloudflareAccessToken(env);
  } catch (error) {
    return grantError(error);
  }
  return { token, row };
}

/** `reconnect_required` is final for the browser: it clears the session and routes to /connect. */
export function grantError(error: unknown): Response {
  const errorCode = error instanceof Error ? error.message : "grant_refresh_failed";
  if (errorCode === "reconnect_required") return Response.json({ error: "reconnect_required" }, { status: 401 });
  if (errorCode === "oauth_not_configured" || errorCode === "grant_refresh_busy") {
    return Response.json({ error: errorCode }, { status: 503 });
  }
  console.error("connect_grant_failed", errorCode);
  return Response.json({ error: "grant_refresh_failed" }, { status: 502 });
}
