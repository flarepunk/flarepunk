// The infra map cache: one sealed JSON document per Worker in KV `CACHE` under `infra:<scriptName>`, with the same
// freshness rules the cloud D1 table used (map 10 min, health 2 min, refresh lease 5 min). KV is the store because the
// map is rebuildable from the Cloudflare API and must not grow D1; a lost or unreadable value is a cache miss.
import type { Env } from "../env.ts";
import { openField, sealField } from "./fields.ts";
import { installationId } from "./session.ts";

export const MAP_TTL_MS = 600_000;
export const HEALTH_TTL_MS = 120_000;
export const REFRESH_LEASE_MS = 300_000;
// Bump when graph construction changes so cached documents built by older rules are rebuilt.
export const GRAPH_VERSION = 6;
const TTL_SECONDS = 7 * 24 * 60 * 60;

export type InfraHealth = "ok" | "stale" | "error" | "unknown";

export type InfraBinding = {
  type: string;
  variable: string;
  resourceId: string;
  resourceName: string;
};

export type InfraUrl = {
  label: string;
  href: string;
  script: string;
  env: string;
  enabled: boolean;
};

export type InfraRoute = {
  address: string;
  type: string;
  target: string;
  env: string;
  enabled: boolean;
  cdn: string;
  zone: string;
  zoneId: string;
  zoneName: string;
  ssl: string;
  https: string;
  minTls: string;
  waf: string;
  bots: string;
};

export type InfraRateLimit = {
  name: string;
  namespaceId: string;
  limit: number | null;
  period: number | null;
};

export type InfraWorkerSettings = {
  compatibilityDate: string | null;
  nodejsCompat: boolean | null;
  observabilityLogs: boolean | null;
  smartPlacement: boolean | null;
  cpuMs: number | null;
  rateLimits: InfraRateLimit[];
};

export type InfraWorker = {
  script: string;
  bindings: InfraBinding[];
  crons: string[];
  handlers: string[] | null;
  settings: InfraWorkerSettings;
  health: InfraHealth;
  healthDetail: string;
};

export type InfraDatabase = {
  id: string;
  name: string;
  script: string;
  fileSize: number | null;
  jurisdiction: string | null;
  region: string | null;
};

export type InfraDocument = {
  graphVersion: number;
  partial: boolean;
  primary: string;
  previewOnly: boolean;
  modifiedOn: string | null;
  version: string | null;
  deployedOn: string | null;
  urls: InfraUrl[];
  routes: InfraRoute[];
  workers: InfraWorker[];
  database: InfraDatabase | null;
  databases: InfraDatabase[];
};

type StripInput = {
  partial?: unknown;
  primary?: unknown;
  previewOnly?: unknown;
  modifiedOn?: unknown;
  version?: unknown;
  deployedOn?: unknown;
  source?: unknown;
  urls?: unknown;
  routes?: unknown;
  workers?: unknown;
  zeroTrust?: unknown;
  database?: unknown;
  [key: string]: unknown;
};

export type InfraCacheRow = {
  connection_id: string;
  account_id: string;
  script_name: string;
  map_fetched_at: string | null;
  health_fetched_at: string | null;
  refreshing_until: string | null;
  last_error_at: string | null;
  document_json: string | null;
};

function key(scriptName: string): string {
  return `infra:${scriptName}`;
}

function purpose(scriptName: string): string {
  return `infra:${scriptName}`;
}

export function parseInfraDocument(row: InfraCacheRow): InfraDocument {
  return JSON.parse(row.document_json ?? "{}") as InfraDocument;
}

export function isCurrentGraph(row: InfraCacheRow): boolean {
  if (!row.document_json) return false;
  try {
    return (JSON.parse(row.document_json) as { graphVersion?: unknown }).graphVersion === GRAPH_VERSION;
  } catch {
    return false;
  }
}

/**
 * The cached row for one Worker, or null. The stored value is sealed with FIELD_KEY; a value this key cannot open,
 * or one written by older graph rules, comes back without a document and callers rescan.
 */
export async function loadInfraCache(env: Env, scriptName: string): Promise<InfraCacheRow | null> {
  const stored = await env.CACHE.get(key(scriptName));
  if (!stored) return null;
  const plaintext = await openField(env.FIELD_KEY, purpose(scriptName), stored);
  if (!plaintext) return null;
  let row: InfraCacheRow;
  try {
    row = JSON.parse(plaintext) as InfraCacheRow;
  } catch {
    return null;
  }
  return isCurrentGraph(row) ? row : { ...row, document_json: null };
}

export function matchesConnection(row: InfraCacheRow, connectionId: string, accountId: string, scriptName: string): boolean {
  return row.connection_id === connectionId && row.account_id === accountId && row.script_name === scriptName;
}

export function isMapStale(row: InfraCacheRow, now = Date.now()): boolean {
  const fetchedAt = row.map_fetched_at ? Date.parse(row.map_fetched_at) : NaN;
  return Number.isNaN(fetchedAt) || now - fetchedAt > MAP_TTL_MS;
}

export function isHealthStale(row: InfraCacheRow, now = Date.now()): boolean {
  const fetchedAt = row.health_fetched_at ? Date.parse(row.health_fetched_at) : NaN;
  return Number.isNaN(fetchedAt) || now - fetchedAt > HEALTH_TTL_MS;
}

export function isLeaseActive(row: InfraCacheRow, now = Date.now()): boolean {
  const until = row.refreshing_until ? Date.parse(row.refreshing_until) : NaN;
  return !Number.isNaN(until) && until > now;
}

async function store(env: Env, scriptName: string, row: InfraCacheRow): Promise<void> {
  const sealed = await sealField(env.FIELD_KEY, purpose(scriptName), JSON.stringify(row));
  await env.CACHE.put(key(scriptName), sealed ?? "{}", { expirationTtl: TTL_SECONDS });
}

function emptyRow(connectionId: string, accountId: string, scriptName: string): InfraCacheRow {
  return {
    connection_id: connectionId,
    account_id: accountId,
    script_name: scriptName,
    map_fetched_at: null,
    health_fetched_at: null,
    refreshing_until: null,
    last_error_at: null,
    document_json: null,
  };
}

/**
 * Best-effort lease: read, then write `refreshing_until`. KV has no compare-and-set, so two isolates can both win;
 * the holder is short (5 min) and a duplicate scan only costs API calls, never a wrong answer.
 */
export async function acquireRefreshLease(env: Env, accountId: string, scriptName: string, until: Date, now: Date): Promise<boolean> {
  const current = await loadInfraCache(env, scriptName);
  if (current && isLeaseActive(current, now.getTime())) return false;
  const row = current ?? emptyRow(await installationId(env), accountId, scriptName);
  await store(env, scriptName, { ...row, refreshing_until: until.toISOString() });
  return true;
}

export async function clearRefreshing(env: Env, scriptName: string): Promise<void> {
  const current = await loadInfraCache(env, scriptName);
  if (!current) return;
  await store(env, scriptName, { ...current, refreshing_until: null });
}

export async function writeInfraDocument(env: Env, accountId: string, scriptName: string, document: InfraDocument): Promise<void> {
  const row = emptyRow(await installationId(env), accountId, scriptName);
  await store(env, scriptName, { ...row, map_fetched_at: new Date().toISOString(), document_json: JSON.stringify(document) });
}

export async function writeInfraHealth(
  env: Env,
  scriptName: string,
  health: Map<string, { health: InfraHealth; healthDetail: string }>,
): Promise<void> {
  const row = await loadInfraCache(env, scriptName);
  if (!row?.document_json) return;
  const document = parseInfraDocument(row);
  for (const worker of document.workers) {
    const updated = health.get(worker.script);
    if (updated) {
      worker.health = updated.health;
      worker.healthDetail = updated.healthDetail;
    }
  }
  await store(env, scriptName, {
    ...row,
    health_fetched_at: new Date().toISOString(),
    document_json: JSON.stringify(document),
  });
}

/** Forgets every cached Worker map (disconnect, or a grant that no longer opens them). */
export async function deleteInfraCache(env: Env): Promise<void> {
  const listed = await env.CACHE.list({ prefix: "infra:" });
  await Promise.all(listed.keys.map((entry) => env.CACHE.delete(entry.name)));
}

export async function deleteInfraScript(env: Env, scriptName: string): Promise<void> {
  await env.CACHE.delete(key(scriptName));
}

export async function setInfraError(env: Env, scriptName: string, at: Date): Promise<void> {
  const current = await loadInfraCache(env, scriptName);
  if (!current) return;
  await store(env, scriptName, { ...current, last_error_at: at.toISOString() });
}

export function stripScan(input: unknown): InfraDocument {
  if (!input || typeof input !== "object") {
    throw new TypeError("stripScan expects an object");
  }
  const scan = input as StripInput;

  return {
    graphVersion: GRAPH_VERSION,
    partial: booleanOr(scan.partial),
    primary: stringOr(scan.primary, ""),
    previewOnly: booleanOr(scan.previewOnly),
    modifiedOn: stringOrNull(scan.modifiedOn),
    version: stringOrNull(scan.version),
    deployedOn: stringOrNull(scan.deployedOn),
    urls: arrayOr(scan.urls).map(stripUrl),
    routes: arrayOr(scan.routes).map(stripRoute),
    workers: arrayOr(scan.workers).map(stripWorker),
    database: scan.database ? stripDatabase(scan.database) : null,
    databases: databasesOf(scan),
  };
}

function databasesOf(scan: StripInput): InfraDatabase[] {
  const listed = arrayOr(scan.databases).map(stripDatabase).filter((row): row is InfraDatabase => Boolean(row?.id));
  if (listed.length > 0) return listed;
  const single = scan.database ? stripDatabase(scan.database) : null;
  return single?.id ? [single] : [];
}

function objectOr(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function booleanOr(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function arrayOr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function healthOr(value: unknown): InfraHealth {
  if (value === "ok" || value === "stale" || value === "error" || value === "unknown") return value;
  return "unknown";
}

function stripUrl(item: unknown): InfraUrl {
  const url = objectOr(item);
  return {
    label: stringOr(url.label, ""),
    href: stringOr(url.href, ""),
    script: stringOr(url.script, ""),
    env: stringOr(url.env, ""),
    enabled: booleanOr(url.enabled),
  };
}

function stripRoute(item: unknown): InfraRoute {
  const route = objectOr(item);
  return {
    address: stringOr(route.address, ""),
    type: stringOr(route.type, ""),
    target: stringOr(route.target, ""),
    env: stringOr(route.env, ""),
    enabled: booleanOr(route.enabled),
    cdn: stringOr(route.cdn, ""),
    zone: stringOr(route.zone, ""),
    zoneId: stringOr(route.zoneId, ""),
    zoneName: stringOr(route.zoneName, ""),
    ssl: stringOr(route.ssl, ""),
    https: stringOr(route.https, ""),
    minTls: stringOr(route.minTls, ""),
    waf: stringOr(route.waf, ""),
    bots: stringOr(route.bots, ""),
  };
}

function stripWorker(item: unknown): InfraWorker {
  const worker = objectOr(item);
  return {
    script: stringOr(worker.script, ""),
    bindings: arrayOr(worker.bindings).map(stripBinding),
    crons: stripCrons(worker.crons),
    handlers: stripHandlers(worker.handlers),
    settings: stripSettings(worker.settings),
    health: healthOr(worker.health),
    healthDetail: stringOr(worker.healthDetail, ""),
  };
}

function stripSettings(value: unknown): InfraWorkerSettings {
  const settings = objectOr(value);
  return {
    compatibilityDate: stringOrNull(settings.compatibilityDate),
    nodejsCompat: booleanOrNull(settings.nodejsCompat),
    observabilityLogs: booleanOrNull(settings.observabilityLogs),
    smartPlacement: booleanOrNull(settings.smartPlacement),
    cpuMs: numberOrNull(settings.cpuMs),
    rateLimits: arrayOr(settings.rateLimits).map(stripRateLimit),
  };
}

function stripRateLimit(item: unknown): InfraRateLimit {
  const row = objectOr(item);
  return {
    name: stringOr(row.name, ""),
    namespaceId: typeof row.namespaceId === "number" ? String(row.namespaceId) : stringOr(row.namespaceId, ""),
    limit: numberOrNull(row.limit),
    period: numberOrNull(row.period),
  };
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function stripCrons(value: unknown): string[] {
  const seen = new Set<string>();
  const crons: string[] = [];
  for (const item of arrayOr(value)) {
    if (typeof item !== "string") continue;
    const cron = item.trim();
    if (!cron || cron.length > 100 || seen.has(cron)) continue;
    seen.add(cron);
    crons.push(cron);
  }
  return crons;
}

function stripHandlers(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const handlers: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const name = item.trim().toLowerCase();
    if (!name || name.length > 40 || seen.has(name)) continue;
    seen.add(name);
    handlers.push(name);
  }
  return handlers;
}

function stripBinding(item: unknown): InfraBinding {
  const binding = objectOr(item);
  return {
    type: stringOr(binding.type, ""),
    variable: stringOr(binding.variable, ""),
    resourceId: stringOr(binding.resourceId, ""),
    resourceName: stringOr(binding.resourceName, ""),
  };
}

function stripDatabase(item: unknown): InfraDatabase | null {
  const db = objectOr(item);
  if (Object.keys(db).length === 0) return null;
  return {
    id: stringOr(db.id, ""),
    name: stringOr(db.name, ""),
    script: stringOr(db.script, ""),
    fileSize: numberOrNull(db.fileSize),
    jurisdiction: stringOrNull(db.jurisdiction),
    region: stringOrNull(db.region),
  };
}
