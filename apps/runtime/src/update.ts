// The runtime updates itself. It fetches the signed manifest, verifies the Ed25519 signature against the keys it ships,
// checks both bundles and the migration checksums, then re-uploads `flarepunk-runtime` with the bindings it already has
// (only RUNTIME_VERSION changes). The new code runs the migrations on its first request, and only after those succeed
// does it upload `flarepunk-mcp`: a Worker cannot reliably call its own workers.dev URL, so the MCP Worker must never be
// newer than the runtime it forwards to.
//
// Every failure keeps the running version and records `update_failed`, which /health surfaces and the dashboard warns
// about. Nothing here logs a URL, a token or bundle contents — codes only.
import { compareVersions, RELEASE_PUBLIC_KEYS, verifyReleaseManifest, type ReleaseManifest } from "@flarepunk/core";
import { sha256Bytes } from "./crypto.ts";
import type { Env } from "./env.ts";
import { cloudflareAccessToken } from "./grant.ts";
import { MIGRATIONS } from "./migrations-data.ts";
import { RUNTIME_SCRIPT } from "./secrets.ts";

const API = "https://api.cloudflare.com/client/v4";
const MCP_SCRIPT = "flarepunk-mcp";
/** The verified newest release, cached so /health never waits on releases.flarepunk.com. */
export const LATEST_KEY = "release_latest";
/** Public keys a previously verified manifest added through `nextKeys` (key rotation). */
export const KEYS_KEY = "release_keys_extra";
/** `{ version, url, sha256 }`: the MCP bundle to upload once the new runtime's migrations have succeeded. */
export const PENDING_MCP_KEY = "pending_mcp_upload";
/** `{ version, code, at }`: the last update attempt that failed. */
export const UPDATE_FAILED_KEY = "update_failed";
export const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const MAX_EXTRA_KEYS = 8;

export type UpdateOptions = {
  /** Trusted Ed25519 public keys, merged over RELEASE_PUBLIC_KEYS. Tests pass a generated keypair's public half here. */
  keys?: Record<string, string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

/** The `/health` view of the newest release this runtime knows about. */
export type UpdateInfo = { available: boolean; version?: string; breaking?: boolean };

type ScriptBinding = { type?: string; name?: string } & Record<string, unknown>;
type ScriptSettings = {
  bindings?: ScriptBinding[];
  compatibility_date?: string;
  compatibility_flags?: string[];
  tags?: string[];
};

/** The cached newest release, refreshed at most every CHECK_INTERVAL_MS. */
type Latest = { version: string; breaking: boolean; schema: number; checkedAt: number };

/**
 * What `/health` reports for `update`, and — when the cache is older than CHECK_INTERVAL_MS — the promise that refreshes
 * it, handed to `refresh` (ctx.waitUntil) so health answers from the cache and never waits on the network.
 */
export async function updateInfo(
  env: Env,
  options: UpdateOptions = {},
  refresh?: (task: Promise<unknown>) => void,
): Promise<UpdateInfo | null> {
  const cached = await latestCached(env);
  const now = (options.now ?? Date.now)();
  if (refresh && (!cached || now - cached.checkedAt > CHECK_INTERVAL_MS)) {
    refresh(refreshLatest(env, options).catch((error: unknown) => console.error("release_check_failed", updateCode(error))));
  }
  if (!cached) return null;
  let comparison: number;
  try {
    comparison = compareVersions(cached.version, env.RUNTIME_VERSION ?? "0.0.0");
  } catch {
    return null;
  }
  // `breaking` only ever comes back on a release that is actually newer: an old breaking release must not block writes.
  if (comparison <= 0) return { available: false, version: cached.version };
  return { available: true, version: cached.version, breaking: cached.breaking };
}

/** Fetches and verifies the manifest and caches it. Used by /health's waitUntil and by the daily cron. */
export async function refreshLatest(env: Env, options: UpdateOptions = {}): Promise<ReleaseManifest> {
  const manifest = await latestManifest(env, options);
  await rememberLatest(env, manifest, options);
  return manifest;
}

/**
 * Installs the newest verified release, or does nothing when this runtime already runs it (or something newer).
 * Throws the failure code after recording `update_failed`, so the caller can answer with it.
 */
export async function applyUpdate(env: Env, options: UpdateOptions = {}): Promise<{ updated: boolean; version: string }> {
  const current = env.RUNTIME_VERSION ?? "0.0.0";
  let manifest: ReleaseManifest | null = null;
  try {
    manifest = await latestManifest(env, options);
    await rememberLatest(env, manifest, options);
    if (compareVersions(manifest.version, current) <= 0) return { updated: false, version: current };

    const bundles = await verifiedBundles(env, manifest, options);
    const token = await cloudflareAccessToken(env);
    const settings = await scriptSettings(env, options, token, RUNTIME_SCRIPT);
    if (!settings) throw new Error("script_settings_failed");
    await uploadScript(env, options, token, RUNTIME_SCRIPT, scriptMetadata(settings, manifest.version), bundles.runtime);

    // The new runtime migrates first and uploads the MCP Worker only after that succeeds (uploadPendingMcp).
    await putSetting(
      env,
      PENDING_MCP_KEY,
      JSON.stringify({ version: manifest.version, url: manifest.mcp.url, sha256: manifest.mcp.sha256 }),
    );
    await clearSetting(env, UPDATE_FAILED_KEY);
    return { updated: true, version: manifest.version };
  } catch (error) {
    const errorCode = updateCode(error);
    if (errorCode !== "release_not_configured" && errorCode !== "reconnect_required") {
      await recordUpdateFailure(env, manifest?.version ?? "", errorCode, options).catch(() => undefined);
    }
    throw new Error(errorCode);
  }
}

/**
 * Uploads `flarepunk-mcp` from the release named in `pending_mcp_upload`, then clears the marker. Called only after the
 * migrations of that release succeeded: a failed migration leaves the marker in place and the MCP Worker untouched.
 */
export async function uploadPendingMcp(env: Env, options: UpdateOptions = {}): Promise<boolean> {
  try {
    const pending = await pendingMcp(env);
    if (!pending) return false;
    if (pending === "invalid") {
      await clearSetting(env, PENDING_MCP_KEY);
      return false;
    }
    const bundle = await downloadBundle(env, options, pending);
    const token = await cloudflareAccessToken(env);
    const settings = await scriptSettings(env, options, token, MCP_SCRIPT);
    if (!settings) {
      // No MCP Worker in this account (self-hosted, or removed by hand): there is nothing to update, and a later
      // provisioning installs the current release.
      await clearSetting(env, PENDING_MCP_KEY);
      console.error("mcp_not_installed");
      return false;
    }
    await uploadScript(env, options, token, MCP_SCRIPT, scriptMetadata(settings), bundle);
    await clearSetting(env, PENDING_MCP_KEY);
    return true;
  } catch (error) {
    // Keep the marker: the runtime already runs the right version, so the MCP upload can be retried on the next cron.
    console.error("mcp_upload_pending", updateCode(error));
    return false;
  }
}

// One attempt per isolate: the marker is read once per isolate (first request or cron), not on every request.
const mcpChecked = new WeakSet<D1Database>();

/**
 * The post-migration half of an update: the new runtime uploads the MCP Worker of the release it just migrated for. The
 * marker is read once per isolate, and only a real upload goes into `ctx.waitUntil` so ordinary requests stay untouched.
 */
export async function schedulePendingMcpUpload(
  env: Env,
  ctx: ExecutionContext | undefined,
  options: UpdateOptions = {},
): Promise<void> {
  if (mcpChecked.has(env.DB)) return;
  mcpChecked.add(env.DB);
  if (!(await pendingMcp(env))) return;
  const task = uploadPendingMcp(env, options);
  if (ctx) ctx.waitUntil(task);
  else await task;
}

async function pendingMcp(env: Env): Promise<{ version: string; url: string; sha256: string } | "invalid" | null> {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
      .bind(PENDING_MCP_KEY)
      .first<{ value: string }>();
    if (!row?.value) return null;
    return readPending(row.value) ?? "invalid";
  } catch {
    return null;
  }
}

/**
 * The multipart metadata for a re-upload: every non-secret binding the script already has, the same compatibility
 * settings and tags, and `keep_bindings: ["secret_text"]` so the runtime's own secrets survive. Only RUNTIME_VERSION
 * changes, and only when a version is given (the MCP Worker has no version var).
 */
function scriptMetadata(settings: ScriptSettings, version?: string): Record<string, unknown> {
  const bindings: ScriptBinding[] = [];
  let versioned = false;
  for (const binding of settings.bindings ?? []) {
    // A secret is not readable here; `keep_bindings` carries it over instead of the metadata.
    if (binding.type === "secret_text") continue;
    if (version !== undefined && binding.type === "plain_text" && binding.name === "RUNTIME_VERSION") {
      versioned = true;
      bindings.push({ ...binding, text: version });
      continue;
    }
    bindings.push(binding);
  }
  // A self-hosted script without the var still has to report the version it now runs.
  if (version !== undefined && !versioned) bindings.push({ type: "plain_text", name: "RUNTIME_VERSION", text: version });
  return {
    main_module: "index.js",
    compatibility_date: settings.compatibility_date,
    compatibility_flags: settings.compatibility_flags,
    bindings,
    keep_bindings: ["secret_text"],
    tags: settings.tags,
  };
}

/** Both bundles, checked against the manifest, plus the migration checksums this release and this code share. */
async function verifiedBundles(
  env: Env,
  manifest: ReleaseManifest,
  options: UpdateOptions,
): Promise<{ runtime: ArrayBuffer; mcp: ArrayBuffer }> {
  for (const entry of manifest.migrations) {
    const embedded = MIGRATIONS.find((migration) => migration.version === entry.version);
    // A version this code does not embed belongs to the bundle being installed; an overlap must match exactly.
    if (embedded && embedded.checksum !== entry.checksum) throw new Error("migration_checksum_mismatch");
  }
  const [runtime, mcp] = await Promise.all([
    downloadBundle(env, options, manifest.runtime),
    downloadBundle(env, options, manifest.mcp),
  ]);
  return { runtime, mcp };
}

async function downloadBundle(
  env: Env,
  options: UpdateOptions,
  bundle: { url: string; sha256: string },
): Promise<ArrayBuffer> {
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(releaseUrl(env, bundle.url), { signal: AbortSignal.timeout(60000) });
  } catch {
    throw new Error("bundle_fetch_failed");
  }
  if (!response.ok) throw new Error("bundle_fetch_failed");
  const bytes = await response.arrayBuffer();
  if ((await sha256Bytes(bytes)) !== bundle.sha256) throw new Error("bundle_checksum_mismatch");
  return bytes;
}

async function scriptSettings(
  env: Env,
  options: UpdateOptions,
  token: string,
  name: string,
): Promise<ScriptSettings | null> {
  const response = await apiFetch(env, options, token, `/workers/scripts/${name}/settings`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("script_settings_failed");
  const body = (await response.json().catch(() => null)) as { result?: ScriptSettings } | null;
  return body?.result ?? {};
}

async function uploadScript(
  env: Env,
  options: UpdateOptions,
  token: string,
  name: string,
  metadata: Record<string, unknown>,
  bytes: ArrayBuffer,
): Promise<void> {
  const form = new FormData();
  form.set("metadata", JSON.stringify(metadata));
  form.set("index.js", new File([bytes], "index.js", { type: "application/javascript+module" }));
  const response = await apiFetch(env, options, token, `/workers/scripts/${name}`, {
    method: "PUT",
    body: form,
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) {
    console.error("script_upload_failed", name, response.status);
    throw new Error("script_upload_failed");
  }
}

async function apiFetch(
  env: Env,
  options: UpdateOptions,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  if (!env.CF_ACCOUNT_ID) throw new Error("cloudflare_not_configured");
  return (options.fetchImpl ?? fetch)(`${API}/accounts/${env.CF_ACCOUNT_ID}${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}` },
    signal: init.signal ?? AbortSignal.timeout(15000),
  });
}

async function latestManifest(env: Env, options: UpdateOptions): Promise<ReleaseManifest> {
  // Resolved before the try: a missing or malformed release origin is `release_not_configured`, not a failed fetch.
  const url = releaseUrl(env, "manifest.json");
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new Error("release_fetch_failed");
  }
  if (!response.ok) throw new Error("release_fetch_failed");
  let signed: unknown;
  try {
    signed = await response.json();
  } catch {
    throw new Error("release_manifest_invalid");
  }
  const manifest = await verify(signed, { ...RELEASE_PUBLIC_KEYS, ...(options.keys ?? {}) }, await extraKeys(env));
  await rememberNextKeys(env, manifest);
  return manifest;
}

/**
 * Ed25519 verification against the shipped keys, then against the keys a previously verified manifest named. A rotated
 * key has no keyId of its own, so it is offered under the keyId this manifest carries.
 */
async function verify(
  signed: unknown,
  keys: Record<string, string>,
  rotated: string[],
): Promise<ReleaseManifest> {
  try {
    return await verifyReleaseManifest(signed, keys);
  } catch (error) {
    const errorCode = error instanceof Error ? error.message : "";
    if (errorCode !== "release_signature_invalid") throw error;
  }
  const keyId = (signed as { keyId?: unknown } | null)?.keyId;
  if (typeof keyId === "string" && keyId) {
    for (const key of rotated) {
      try {
        return await verifyReleaseManifest(signed, { [keyId]: key });
      } catch {
        // Not this one: try the next rotated key.
      }
    }
  }
  throw new Error("release_signature_invalid");
}

function releaseUrl(env: Env, relative: string): string {
  const origin = env.RELEASES_ORIGIN;
  if (!origin) throw new Error("release_not_configured");
  try {
    return new URL(relative, origin.endsWith("/") ? origin : `${origin}/`).toString();
  } catch {
    throw new Error("release_manifest_invalid");
  }
}

async function rememberLatest(env: Env, manifest: ReleaseManifest, options: UpdateOptions): Promise<void> {
  const latest: Latest = {
    version: manifest.version,
    breaking: manifest.breaking === true,
    schema: manifest.schema,
    checkedAt: (options.now ?? Date.now)(),
  };
  await putSetting(env, LATEST_KEY, JSON.stringify(latest));
}

async function latestCached(env: Env): Promise<Latest | null> {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(LATEST_KEY).first<{ value: string }>();
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value) as Partial<Latest>;
    if (typeof parsed.version !== "string" || typeof parsed.checkedAt !== "number") return null;
    return {
      version: parsed.version,
      breaking: parsed.breaking === true,
      schema: Number(parsed.schema ?? 0),
      checkedAt: parsed.checkedAt,
    };
  } catch {
    return null;
  }
}

async function extraKeys(env: Env): Promise<string[]> {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(KEYS_KEY).first<{ value: string }>();
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((key): key is string => typeof key === "string" && key.length > 0);
  } catch {
    return [];
  }
}

async function rememberNextKeys(env: Env, manifest: ReleaseManifest): Promise<void> {
  const next = manifest.nextKeys ?? [];
  if (next.length === 0) return;
  const merged = [...new Set([...(await extraKeys(env)), ...next])].slice(-MAX_EXTRA_KEYS);
  await putSetting(env, KEYS_KEY, JSON.stringify(merged));
}

async function recordUpdateFailure(env: Env, version: string, errorCode: string, options: UpdateOptions): Promise<void> {
  await putSetting(
    env,
    UPDATE_FAILED_KEY,
    JSON.stringify({ version, code: errorCode, at: new Date((options.now ?? Date.now)()).toISOString() }),
  );
}

function readPending(raw: string): { version: string; url: string; sha256: string } | null {
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; url?: unknown; sha256?: unknown };
    if (typeof parsed.version !== "string" || typeof parsed.url !== "string" || typeof parsed.sha256 !== "string") {
      return null;
    }
    return { version: parsed.version, url: parsed.url, sha256: parsed.sha256 };
  } catch {
    return null;
  }
}

const CODES = new Set([
  "release_not_configured",
  "release_fetch_failed",
  "release_signature_invalid",
  "release_manifest_invalid",
  "bundle_fetch_failed",
  "bundle_checksum_mismatch",
  "migration_checksum_mismatch",
  "cloudflare_not_configured",
  "reconnect_required",
  "script_settings_failed",
  "script_upload_failed",
]);

/** A code this module raises, or `update_failed` for anything else (a network error, an aborted request). */
function updateCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return CODES.has(message) ? message : "update_failed";
}

async function putSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, value)
    .run();
}

async function clearSetting(env: Env, key: string): Promise<void> {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}
