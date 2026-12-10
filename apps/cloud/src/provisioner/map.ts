// Read-only inspection of one account: which of our resources already exist, and whether each one is ours (its marker
// agrees), looks like ours but has no marker (adoptable after one confirmation), or is somebody else's (conflict).
// Nothing in here writes. `inspect` is the single source of truth for both `plan` and `apply`.
import { cf, cfJson, cfList, jsonBody } from "./cf.ts";
import { requireAccount } from "./oauth.ts";
import type { Continuation, FetchLike, Plan, PlannedResource, Release, ReleaseSource, ResourceState } from "./types.ts";

export const RUNTIME_SCRIPT = "flarepunk-runtime";
export const MCP_SCRIPT = "flarepunk-mcp";
export const DATA_DATABASE = "flarepunk-data";
/** Self-hosted runtimes keep their D1 under this name (apps/runtime/wrangler.json); they are adopted, not recreated. */
export const SELF_HOSTED_DATABASE = "flarepunk";
export const CACHE_NAMESPACE = "flarepunk-cache";
export const MARKER_KEY = "__flarepunk";
/** The runtime Worker's compatibility date. It must match apps/runtime/wrangler.json for the uploaded script. */
export const RUNTIME_COMPATIBILITY_DATE = "2026-10-01";
/**
 * The keys the runtime writes into flarepunk-cache, and the file that writes each one: `__flarepunk` the installation
 * marker (`apps/cloud/src/provisioner/apply.ts`, `apps/runtime/src/install.ts`), `infra:` the sealed architecture map per
 * Worker (`apps/runtime/src/connect/infra-cache.ts`), `shot:` the screenshot bytes and `shotlock:` the capture lease
 * (`apps/runtime/src/connect/screenshot.ts`), `icon:` the cached favicon (`apps/runtime/src/connect/icon.ts`).
 * A namespace holding anything else belongs to someone else.
 */
const OUR_KV_KEYS = [MARKER_KEY, "infra:", "shot:", "shotlock:", "icon:"];
/**
 * Cloudflare keeps its own tables in every D1 database: `_cf_KV` from the moment it is created, `sqlite_*` once a table
 * uses AUTOINCREMENT. They are never a user's data, so the catalog query leaves them out and the code below drops them
 * again (a database is only "empty" when nothing the user could own is in it).
 */
const USER_TABLES_SQL =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'";
const INTERNAL_TABLE = /^(_cf_|sqlite_)/;

type DatabaseFacts = { name: string; id: string; marker: string | null; looksOurs: boolean; empty: boolean };
type CacheFacts = { title: string; id: string; marker: string | null; looksOurs: boolean };
type WorkerFacts = { marker: string | null; version: string | null; looksOurs: boolean };

export type Inspection = {
  plan: Plan;
  accountName: string;
  /** `next` is the existing workers.dev subdomain, or the safe default apply creates from the account name. */
  subdomain: { current: string | null; next: string };
  database: { name: string; id: string } | null;
  cache: { title: string; id: string } | null;
  runtime: { marker: string | null; version: string | null } | null;
  mcp: { marker: string | null } | null;
  installationId: string | null;
  release: Release;
};

export async function inspect(input: {
  fetchImpl: FetchLike;
  releases: ReleaseSource;
  continuation: Continuation;
  accountId: string;
}): Promise<Inspection> {
  const { fetchImpl, releases, continuation, accountId } = input;
  const token = continuation.accessToken;

  const release = await releases.latest();
  const account = await requireAccount(fetchImpl, token, accountId);
  const subdomain = await workersSubdomain(fetchImpl, token, accountId);
  const next = subdomain ?? deriveSubdomain(account.name);
  const runtimeUrl = `https://${RUNTIME_SCRIPT}.${next}.workers.dev`;

  const databases = await findDatabases(fetchImpl, token, accountId);
  const cache = await findCache(fetchImpl, token, accountId);
  const runtime = await findWorker(fetchImpl, token, accountId, RUNTIME_SCRIPT);
  const mcp = await findWorker(fetchImpl, token, accountId, MCP_SCRIPT);

  const markers = [
    ...new Set(
      [...databases.map((database) => database.marker), cache?.marker ?? null, runtime?.marker ?? null, mcp?.marker ?? null].filter(
        (marker): marker is string => Boolean(marker),
      ),
    ),
  ];
  const mismatch = markers.length > 1;
  const installationId = markers.length === 1 ? markers[0]! : null;

  const classify = (marker: string | null, looksOurs: boolean, adoptReason: string): { state: ResourceState; reason?: string } => {
    if (marker) return mismatch ? { state: "conflict", reason: "installation_marker_mismatch" } : { state: "ours" };
    if (looksOurs) return { state: "adoptable", reason: adoptReason };
    return { state: "conflict", reason: "unrecognized" };
  };
  const withReason = (entry: { state: ResourceState; reason?: string }) => (entry.reason ? { state: entry.state, reason: entry.reason } : { state: entry.state });

  const resources: PlannedResource[] = [];
  const databaseStates = new Map<string, ResourceState>();
  for (const database of databases) {
    const reason = database.empty ? "empty_database" : database.name === SELF_HOSTED_DATABASE ? "self_hosted_schema" : "runtime_schema";
    const entry = classify(database.marker, database.looksOurs, reason);
    databaseStates.set(database.id, entry.state);
    resources.push({ kind: "d1", name: database.name, id: database.id, ...withReason(entry) });
  }
  if (!databases.length) resources.push({ kind: "d1", name: DATA_DATABASE, state: "missing" });

  const cacheEntry = cache ? classify(cache.marker, cache.looksOurs, "empty_or_cache_keys") : { state: "missing" as ResourceState };
  resources.push({ kind: "kv", name: CACHE_NAMESPACE, ...(cache ? { id: cache.id } : {}), ...withReason(cacheEntry) });

  const runtimeEntry = runtime ? classify(runtime.marker, runtime.looksOurs, "flarepunk_tag") : { state: "missing" as ResourceState };
  resources.push({ kind: "runtime", name: RUNTIME_SCRIPT, ...withReason(runtimeEntry) });

  const mcpEntry = mcp ? classify(mcp.marker, mcp.looksOurs, "flarepunk_tag") : { state: "missing" as ResourceState };
  resources.push({ kind: "mcp", name: MCP_SCRIPT, ...withReason(mcpEntry) });

  const reusable =
    databases.find((database) => database.name === DATA_DATABASE && databaseStates.get(database.id) !== "conflict") ??
    databases.find((database) => database.name === SELF_HOSTED_DATABASE && databaseStates.get(database.id) !== "conflict") ??
    null;

  return {
    plan: {
      accountId,
      runtimeUrl,
      release: { version: release.manifest.version, runtimeSha256: release.manifest.runtime.sha256, mcpSha256: release.manifest.mcp.sha256 },
      resources,
      installed: runtime !== null && (await runtimeInstalled(fetchImpl, runtimeUrl)),
    },
    accountName: account.name,
    subdomain: { current: subdomain, next },
    database: reusable ? { name: reusable.name, id: reusable.id } : null,
    cache: cache && cacheEntry.state !== "conflict" ? { title: cache.title, id: cache.id } : null,
    runtime: runtime ? { marker: runtime.marker, version: runtime.version } : null,
    mcp: mcp ? { marker: mcp.marker } : null,
    installationId,
    release,
  };
}

/** New-browser lookup: the runtime URL only, or null when this account has no runtime yet. */
export async function lookupRuntime(input: { fetchImpl: FetchLike; continuation: Continuation; accountId: string }): Promise<{ runtimeUrl: string | null }> {
  const token = input.continuation.accessToken;
  await requireAccount(input.fetchImpl, token, input.accountId);
  const subdomain = await workersSubdomain(input.fetchImpl, token, input.accountId);
  if (!subdomain) return { runtimeUrl: null };
  const exists = (await listWorkers(input.fetchImpl, token, input.accountId)).some((entry) => entry.id === RUNTIME_SCRIPT);
  return { runtimeUrl: exists ? `https://${RUNTIME_SCRIPT}.${subdomain}.workers.dev` : null };
}

/** Lowercase, a–z 0–9 and hyphens, at most 32 characters: a workers.dev subdomain Cloudflare accepts. */
export function deriveSubdomain(accountName: string): string {
  const slug = accountName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "");
  return slug || "flarepunk";
}

async function workersSubdomain(fetchImpl: FetchLike, token: string, accountId: string): Promise<string | null> {
  const { result } = await cfJson<{ subdomain?: unknown }>(fetchImpl, token, `/accounts/${accountId}/workers/subdomain`);
  return typeof result?.subdomain === "string" && result.subdomain ? result.subdomain : null;
}

async function findDatabases(fetchImpl: FetchLike, token: string, accountId: string): Promise<DatabaseFacts[]> {
  const found: DatabaseFacts[] = [];
  for (const name of [DATA_DATABASE, SELF_HOSTED_DATABASE]) {
    // Cloudflare's `name` filter is a substring match, so `flarepunk` also answers with `flarepunk-operator` and
    // `flarepunk-data`: the exact name is decided here, after walking every page the filter returned.
    const entries = await cfList<{ uuid?: unknown; name?: unknown }>(
      fetchImpl,
      token,
      `/accounts/${accountId}/d1/database?name=${encodeURIComponent(name)}`,
    );
    for (const entry of entries) {
      if (typeof entry.uuid !== "string" || typeof entry.name !== "string" || entry.name !== name) continue;
      if (found.some((database) => database.id === entry.uuid)) continue;
      found.push({ id: entry.uuid, name: entry.name, ...(await probeDatabase(fetchImpl, token, accountId, entry.uuid)) });
    }
  }
  return found;
}

async function probeDatabase(
  fetchImpl: FetchLike,
  token: string,
  accountId: string,
  databaseId: string,
): Promise<{ marker: string | null; looksOurs: boolean; empty: boolean }> {
  const markerRows = await databaseQuery(fetchImpl, token, accountId, databaseId, "SELECT value FROM settings WHERE key = 'installation_id'");
  const value = markerRows?.[0]?.value;
  if (typeof value === "string" && value) return { marker: value, looksOurs: true, empty: false };
  const schema = await databaseQuery(fetchImpl, token, accountId, databaseId, USER_TABLES_SQL);
  const tables = new Set(
    (schema ?? []).map((row) => String(row.name ?? "")).filter((name) => name !== "" && !INTERNAL_TABLE.test(name)),
  );
  // A database with no user tables holds nothing to overwrite: the storage step of an interrupted apply creates exactly
  // this (a fresh D1 answering with `_cf_KV` and nothing else), so it is adoptable (after one confirmation) instead of a
  // conflict. A failed schema read is not "empty".
  const empty = schema !== null && tables.size === 0;
  const looksOurs = empty || tables.has("schema_migrations") || (tables.has("projects") && tables.has("members") && tables.has("settings"));
  return { marker: null, looksOurs, empty };
}

async function databaseQuery(
  fetchImpl: FetchLike,
  token: string,
  accountId: string,
  databaseId: string,
  sql: string,
): Promise<Record<string, unknown>[] | null> {
  const response = await cf(fetchImpl, token, `/accounts/${accountId}/d1/database/${databaseId}/query`, { method: "POST", ...jsonBody({ sql }) });
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as { result?: { results?: Record<string, unknown>[] }[] } | null;
  return body?.result?.[0]?.results ?? null;
}

async function findCache(fetchImpl: FetchLike, token: string, accountId: string): Promise<CacheFacts | null> {
  const namespaces = await cfList<{ id?: unknown; title?: unknown }>(fetchImpl, token, `/accounts/${accountId}/storage/kv/namespaces`);
  const namespace = namespaces.find((entry) => entry.title === CACHE_NAMESPACE && typeof entry.id === "string");
  if (!namespace || typeof namespace.id !== "string") return null;
  const marker = await cacheMarker(fetchImpl, token, accountId, namespace.id);
  if (marker) return { id: namespace.id, title: CACHE_NAMESPACE, marker, looksOurs: true };
  const { result: keys } = await cfJson<{ name?: unknown }[]>(
    fetchImpl,
    token,
    `/accounts/${accountId}/storage/kv/namespaces/${namespace.id}/keys?limit=1000`,
  );
  const names = (keys ?? []).map((key) => String(key.name ?? "")).filter(Boolean);
  const looksOurs = names.every((name) => OUR_KV_KEYS.some((prefix) => name === prefix || name.startsWith(prefix)));
  return { id: namespace.id, title: CACHE_NAMESPACE, marker: null, looksOurs };
}

async function cacheMarker(fetchImpl: FetchLike, token: string, accountId: string, namespaceId: string): Promise<string | null> {
  const response = await cf(fetchImpl, token, `/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/values/${MARKER_KEY}`);
  if (!response.ok) return null;
  const text = await response.text().catch(() => "");
  try {
    const value = JSON.parse(text) as { installationId?: unknown };
    return typeof value.installationId === "string" && value.installationId ? value.installationId : null;
  } catch {
    return null;
  }
}

/** Every script in the account, all pages: the first page is not the account. */
async function listWorkers(fetchImpl: FetchLike, token: string, accountId: string): Promise<{ id?: unknown; tags?: unknown }[]> {
  return cfList<{ id?: unknown; tags?: unknown }>(fetchImpl, token, `/accounts/${accountId}/workers/scripts`);
}

async function findWorker(fetchImpl: FetchLike, token: string, accountId: string, name: string): Promise<WorkerFacts | null> {
  const script = (await listWorkers(fetchImpl, token, accountId)).find((entry) => entry.id === name);
  if (!script) return null;
  const tags = Array.isArray(script.tags) ? script.tags.filter((tag): tag is string => typeof tag === "string") : [];
  const { result: settings } = await cfJson<{ bindings?: unknown; tags?: unknown }>(
    fetchImpl,
    token,
    `/accounts/${accountId}/workers/scripts/${name}/settings`,
  );
  const settingsTags = Array.isArray(settings?.tags) ? settings.tags.filter((tag): tag is string => typeof tag === "string") : [];
  const bindings = Array.isArray(settings?.bindings) ? (settings.bindings as { name?: unknown; text?: unknown }[]) : [];
  const text = (binding: string): string | null => {
    const entry = bindings.find((candidate) => candidate.name === binding);
    return typeof entry?.text === "string" && entry.text ? entry.text : null;
  };
  return {
    marker: text("INSTALLATION_ID"),
    version: text("RUNTIME_VERSION"),
    looksOurs: [...tags, ...settingsTags].includes("flarepunk"),
  };
}

async function runtimeInstalled(fetchImpl: FetchLike, runtimeUrl: string): Promise<boolean> {
  try {
    const response = await fetchImpl(`${runtimeUrl}/health`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
    if (!response.ok) return false;
    const body = (await response.json().catch(() => null)) as { installed?: unknown } | null;
    return body?.installed === true;
  } catch {
    return false;
  }
}
