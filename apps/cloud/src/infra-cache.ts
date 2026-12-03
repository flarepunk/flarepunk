import { openForSession, sealForSession, sealInfraPurpose } from "./session-crypto.ts";

export const MAP_TTL_MS = 600_000;
export const HEALTH_TTL_MS = 120_000;
export const REFRESH_LEASE_MS = 300_000;
// Bump when graph construction changes so cached documents built by older rules are rebuilt.
export const GRAPH_VERSION = 6;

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
 * Rows written by older graph rules come back without a document, so callers rescan. `document_json` is sealed at rest with the
 * session cookie (see session-crypto.ts); the returned row carries the opened JSON, or null when it cannot be opened, which callers
 * already treat as a cache miss.
 */
export async function loadInfraCache(db: D1Database, secret: string, connectionId: string, scriptName: string): Promise<InfraCacheRow | null> {
  const row = await db
    .prepare(
      "SELECT connection_id, account_id, script_name, map_fetched_at, health_fetched_at, refreshing_until, last_error_at, document_json FROM infra_cache WHERE connection_id = ? AND script_name = ?",
    )
    .bind(connectionId, scriptName)
    .first<InfraCacheRow>();
  if (!row) return null;
  const opened = { ...row, document_json: await openForSession(secret, sealInfraPurpose(scriptName), row.document_json) };
  return isCurrentGraph(opened) ? opened : { ...opened, document_json: null };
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

export async function acquireRefreshLease(
  db: D1Database,
  connectionId: string,
  accountId: string,
  scriptName: string,
  until: Date,
  now: Date,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO infra_cache (connection_id, account_id, script_name, refreshing_until)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(connection_id, script_name) DO UPDATE SET
         refreshing_until = excluded.refreshing_until
       WHERE refreshing_until IS NULL OR refreshing_until < ?`,
    )
    .bind(connectionId, accountId, scriptName, until.toISOString(), now.toISOString())
    .run();
  return (result.meta?.changes ?? 0) >= 1;
}

export async function clearRefreshing(db: D1Database, connectionId: string, scriptName: string): Promise<void> {
  await db.prepare("UPDATE infra_cache SET refreshing_until = NULL WHERE connection_id = ? AND script_name = ?").bind(connectionId, scriptName).run();
}

export async function writeInfraDocument(
  db: D1Database,
  secret: string,
  connectionId: string,
  accountId: string,
  scriptName: string,
  document: InfraDocument,
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO infra_cache (connection_id, account_id, script_name, map_fetched_at, health_fetched_at, refreshing_until, last_error_at, document_json)
       VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?)
       ON CONFLICT(connection_id, script_name) DO UPDATE SET
         account_id = excluded.account_id,
         map_fetched_at = excluded.map_fetched_at,
         health_fetched_at = NULL,
         refreshing_until = NULL,
         last_error_at = NULL,
         document_json = excluded.document_json`,
    )
    .bind(connectionId, accountId, scriptName, now, await sealForSession(secret, sealInfraPurpose(scriptName), JSON.stringify(document)))
    .run();
}

export async function writeInfraHealth(
  db: D1Database,
  secret: string,
  connectionId: string,
  scriptName: string,
  health: Map<string, { health: InfraHealth; healthDetail: string }>,
): Promise<void> {
  const row = await loadInfraCache(db, secret, connectionId, scriptName);
  if (!row?.document_json) return;
  const document = parseInfraDocument(row);
  for (const worker of document.workers) {
    const updated = health.get(worker.script);
    if (updated) {
      worker.health = updated.health;
      worker.healthDetail = updated.healthDetail;
    }
  }
  const now = new Date().toISOString();
  await db
    .prepare("UPDATE infra_cache SET health_fetched_at = ?, document_json = ? WHERE connection_id = ? AND script_name = ?")
    .bind(now, await sealForSession(secret, sealInfraPurpose(scriptName), JSON.stringify(document)), connectionId, scriptName)
    .run();
}

export async function deleteInfraCache(db: D1Database, connectionId: string): Promise<void> {
  await db.prepare("DELETE FROM infra_cache WHERE connection_id = ?").bind(connectionId).run();
}

export async function deleteInfraScript(db: D1Database, connectionId: string, scriptName: string): Promise<void> {
  await db.prepare("DELETE FROM infra_cache WHERE connection_id = ? AND script_name = ?").bind(connectionId, scriptName).run();
}

export async function setInfraError(db: D1Database, connectionId: string, scriptName: string, at: Date): Promise<void> {
  await db
    .prepare("UPDATE infra_cache SET last_error_at = ? WHERE connection_id = ? AND script_name = ?")
    .bind(at.toISOString(), connectionId, scriptName)
    .run();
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
