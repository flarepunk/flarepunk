import { cfGet, cfStatus } from "./cf.ts";
import { isFlarepunkRule, managedWafLabel } from "./edge-defaults.ts";
import { environmentSiblings, listEnvironments } from "./environments.ts";

export type ScanBinding = {
  type: string;
  variable: string;
  resourceId: string;
  resourceName: string;
};

export type Health = "ok" | "stale" | "error" | "unknown";

export type ScanUrl = {
  label: string;
  href: string;
  script: string;
  env: string;
  enabled: boolean;
};

export type ScanRoute = {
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

export type WorkerRateLimit = {
  name: string;
  namespaceId: string;
  limit: number | null;
  period: number | null;
};

export type WorkerSettings = {
  compatibilityDate: string | null;
  nodejsCompat: boolean | null;
  observabilityLogs: boolean | null;
  smartPlacement: boolean | null;
  cpuMs: number | null;
  rateLimits: WorkerRateLimit[];
};

export type Scan = {
  partial: boolean;
  primary: string;
  // True when the primary Worker exists but has no versions yet (only branch previews).
  previewOnly?: boolean;
  modifiedOn: string | null;
  version: string | null;
  deployedOn: string | null;
  source: string | null;
  urls: ScanUrl[];
  routes: ScanRoute[];
  workers: { script: string; bindings: ScanBinding[]; crons: string[]; handlers: string[] | null; settings: WorkerSettings; health: Health; healthDetail: string }[];
  zeroTrust: {
    reconnect: boolean;
    policiesReconnect: boolean;
    routesReconnect: boolean;
    apps: { name: string; domain: string; type: string }[];
    policies: { app: string; name: string; decision: string; order: string }[];
    routes: { network: string; tunnel: string }[];
  };
  database: BoundDatabase | null;
  databases: BoundDatabase[];
};

export type BoundDatabase = {
  id: string;
  name: string;
  script: string;
  fileSize: number | null;
  jurisdiction: string | null;
  region: string | null;
};

export type DatabaseReads = {
  total: number;
  bars: number[];
};

type Binding = {
  type?: string;
  name?: string;
  text?: string;
  namespace_id?: string;
  simple?: { limit?: number; period?: number };
  id?: string;
  database_id?: string;
  bucket_name?: string;
  queue_name?: string;
  service?: string;
  class_name?: string;
  script_name?: string;
  namespace?: string;
  instance_name?: string;
  dataset?: string;
  pipeline?: string;
  stream?: string;
  index_name?: string;
  workflow_name?: string;
  certificate_id?: string;
  secret_name?: string;
  store_id?: string;
  app_id?: string;
  service_id?: string;
  network_id?: string;
  tunnel_id?: string;
  part?: string;
  old_name?: string;
  version_id?: string;
};

type Settings = {
  bindings?: Binding[];
  ratelimits?: Binding[];
  compatibility_date?: string;
  compatibility_flags?: string[];
  placement?: { mode?: string };
  observability?: { enabled?: boolean; logs?: { enabled?: boolean } };
  limits?: { cpu_ms?: number };
  queues?: {
    producers?: { binding?: string; queue?: string }[];
    consumers?: { queue?: string }[];
  };
};

export function toWorkerSettings(settings: Settings): WorkerSettings {
  const flags = settings.compatibility_flags;
  const date = settings.compatibility_date?.trim() ?? "";
  return {
    compatibilityDate: date || null,
    nodejsCompat: Array.isArray(flags) ? flags.includes("nodejs_compat") || flags.includes("nodejs_compat_v2") : null,
    observabilityLogs: settings.observability
      ? Boolean(settings.observability.logs?.enabled ?? settings.observability.enabled)
      : null,
    smartPlacement: settings.placement ? settings.placement.mode === "smart" : null,
    cpuMs: numberish(settings.limits?.cpu_ms),
    rateLimits: rateLimitsOf(settings),
  };
}

function rateLimitsOf(settings: Settings): WorkerRateLimit[] {
  const rows = [...(settings.bindings ?? []), ...(settings.ratelimits ?? [])];
  const seen = new Set<string>();
  const limits: WorkerRateLimit[] = [];
  for (const binding of rows) {
    if (!isRateLimit(binding)) continue;
    const name = binding.name || "";
    const namespaceId = binding.namespace_id == null ? "" : String(binding.namespace_id as string | number);
    const key = `${name}:${namespaceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    limits.push({
      name,
      namespaceId,
      limit: numberish(binding.simple?.limit),
      period: numberish(binding.simple?.period),
    });
  }
  return limits;
}

function isRateLimit(binding: Binding): boolean {
  const type = (binding.type || "").toLowerCase().replace(/[_-]/g, "");
  return type === "ratelimit";
}

function numberish(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const next = Number(value);
    if (Number.isFinite(next)) return next;
  }
  return null;
}

type ScriptRow = { id?: string; name?: string; modified_on?: string; tags?: string[] | null; handlers?: string[] | null };

const cache = new Map<string, { at: number; body: Scan }>();
const SCRIPT_CAP = 40;
const ZONE_CAP = 10;

export async function scanArchitecture(token: string, accountId: string, scriptName: string): Promise<Scan> {
  const key = `${accountId}:${scriptName}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.body;
  const body = await buildScan(token, accountId, scriptName);
  cache.set(key, { at: Date.now(), body });
  return body;
}

export async function scanConnectionMap(token: string, accountId: string, scriptName: string): Promise<Scan> {
  return buildScanMap(token, accountId, scriptName);
}

export type LiveZone = {
  zoneId: string;
  zoneName: string;
  hosts: string[];
  wildcards: string[];
};

export type ZoneRule = {
  name: string;
  phase: "Redirect" | "Configuration" | "Origin" | "Cache";
  summary: string;
  scope: string;
  flarepunk: boolean;
  // Write identity for the Host pane. Optional so older cached scan payloads still parse.
  id?: string;
  rulesetId?: string;
  zoneId?: string;
  enabled?: boolean;
  expression?: string;
};

export type ZoneRules = {
  reconnect: boolean;
  partial: boolean;
  rules: ZoneRule[];
};

export type ConnectionLive = {
  source: string | null;
  zeroTrust: Scan["zeroTrust"];
  rules: ZoneRules;
  health?: Map<string, { health: Health; healthDetail: string }>;
};

export async function scanConnectionLive(
  token: string,
  accountId: string,
  scriptName: string,
  connectedScripts: string[],
  hosts: string[],
  includeHealth: boolean,
  zones: LiveZone[] = [],
  discoveryPartial = false,
): Promise<ConnectionLive> {
  const [source, zeroTrust, rules] = await Promise.all([
    readDeploymentSource(token, accountId, scriptName),
    readZeroTrust(token, accountId, hosts),
    readZoneRules(token, zones, discoveryPartial),
  ]);
  const result: ConnectionLive = { source, zeroTrust, rules };
  if (includeHealth) {
    result.health = await readHealth(token, accountId, connectedScripts);
  }
  return result;
}

async function buildScan(token: string, accountId: string, scriptName: string): Promise<Scan> {
  const core = await buildScanCore(token, accountId, scriptName);
  const [source, health, zeroTrust] = await Promise.all([
    readDeploymentSource(token, accountId, scriptName),
    readHealth(token, accountId, core.connected),
    readZeroTrust(token, accountId, routeHosts(core.routes)),
  ]);

  return {
    ...core,
    source,
    workers: core.workers.map((worker) => ({ ...worker, ...(health.get(worker.script) ?? unknownHealth()) })),
    zeroTrust,
  };
}

async function buildScanMap(token: string, accountId: string, scriptName: string): Promise<Scan> {
  const core = await buildScanCore(token, accountId, scriptName);
  return {
    ...core,
    source: null,
    workers: core.workers.map((worker) => ({ ...worker, ...unknownHealth() })),
    zeroTrust: { reconnect: false, policiesReconnect: false, routesReconnect: false, apps: [], policies: [], routes: [] },
  };
}

type CoreScan = Omit<Scan, "source" | "zeroTrust" | "workers"> & {
  workers: { script: string; bindings: ScanBinding[]; crons: string[]; handlers: string[] | null; settings: WorkerSettings }[];
  connected: string[];
};

async function buildScanCore(token: string, accountId: string, scriptName: string): Promise<CoreScan> {
  const [listed, environments] = await Promise.all([
    cfGet<{ result?: ScriptRow[]; result_info?: { total_count?: number } }>(
      token,
      `/accounts/${accountId}/workers/scripts?per_page=${SCRIPT_CAP}`,
    ),
    listEnvironments(token, accountId, scriptName).catch(() => null),
  ]);
  // Branch Previews are deployments of this same Worker, not scripts. Only Cloudflare tags decide
  // which other scripts are excluded: sibling environments (cf:service) and cf:preview-tagged scripts.
  const siblings = environmentSiblings(environments, scriptName);
  const scripts = (listed.result ?? []).slice(0, SCRIPT_CAP);
  const partialList = (listed.result_info?.total_count ?? scripts.length) > SCRIPT_CAP;
  const primaryRead = await readPrimarySettings(token, accountId, scriptName);
  const primarySettings = primaryRead.settings;
  const others = scripts
    .filter((row) => {
      const id = scriptId(row);
      return typeof id === "string" && id !== scriptName && !isExcludedScript(id, row.tags, siblings);
    })
    .map((row) => scriptId(row) as string);
  const settings = new Map<string, Settings>([[scriptName, primarySettings]]);
  for (let i = 0; i < others.length; i += 5) {
    const chunk = others.slice(i, i + 5);
    const rows = await Promise.all(chunk.map(async (name) => [name, await readSettings(token, accountId, name).catch(() => null)] as const));
    for (const [name, row] of rows) {
      if (row) settings.set(name, row);
    }
  }

  const connected = connectedWorkerNames(scriptName, settings).filter((name) => {
    if (name === scriptName) return true;
    const row = scripts.find((script) => scriptId(script) === name);
    return !isExcludedScript(name, row?.tags, siblings);
  });
  for (const name of connected) {
    if (settings.has(name)) continue;
    settings.set(name, await readSettings(token, accountId, name).catch(() => ({ bindings: [] })));
  }

  const [names, schedules] = await Promise.all([
    resourceNames(token, accountId, connected.flatMap((script) => bindingsOf(settings.get(script) ?? {}))),
    readSchedules(token, accountId, connected),
  ]);
  const workers = connected.map((script) => {
    const row = settings.get(script) ?? {};
    return {
      script,
      bindings: bindingsOf(row).map((binding) => toBinding(binding, names)),
      crons: schedules.get(script) ?? [],
      handlers: scriptHandlers(scripts.find((item) => scriptId(item) === script)),
      settings: toWorkerSettings(row),
    };
  });

  const domains = await readDomains(token, accountId, connected);
  const subdomain = await workersDev(token, accountId, connected);
  const routed = await readRoutes(token, accountId, connected);
  const deployment = await readDeploymentMeta(token, accountId, scriptName);
  const modifiedOn = scripts.find((script) => scriptId(script) === scriptName)?.modified_on ?? null;
  const databases = await readDatabase(token, accountId, workers);
  const routes = [...domains.routes, ...routed.routes, ...subdomain.routes];
  const enriched = await enrichRoutes(token, accountId, routed.zones, routes);

  return {
    partial: partialList || routed.partial,
    primary: scriptName,
    previewOnly: primaryRead.previewOnly,
    modifiedOn,
    version: deployment.version,
    deployedOn: deployment.deployedOn ?? modifiedOn,
    urls: [...domains.urls, ...routed.urls, ...subdomain.urls],
    routes: enriched,
    workers,
    connected,
    database: databases[0] ?? null,
    databases,
  };
}

function scriptId(script: ScriptRow): string | undefined {
  return script.id || script.name;
}

export function isExcludedScript(script: string, tags: string[] | null | undefined, siblings: Set<string>): boolean {
  if (siblings.has(script)) return true;
  for (const tag of tags ?? []) {
    const lower = tag.trim().toLowerCase();
    if (lower === "cf:preview" || lower.startsWith("cf:preview=") || lower.startsWith("cf:preview:")) return true;
  }
  return false;
}

function bindingsOf(settings: Settings): Binding[] {
  const fromQueues = [
    ...(settings.queues?.producers ?? []).map((row) => ({ type: "queue", name: row.binding, queue_name: row.queue })),
    ...(settings.queues?.consumers ?? []).map((row) => ({ type: "queue", name: row.queue, queue_name: row.queue })),
  ];
  return [...(settings.bindings ?? []), ...fromQueues].filter((binding) => binding.type && binding.name);
}

function queueNames(settings: Settings): Set<string> {
  return new Set(
    bindingsOf(settings)
      .filter((binding) => binding.type === "queue" && binding.queue_name)
      .map((binding) => binding.queue_name as string),
  );
}

function workerTargets(binding: Binding): string[] {
  if ((binding.type === "service" || binding.type === "service_namespace") && binding.service) return [binding.service];
  if (binding.type === "durable_object_namespace" && binding.script_name) return [binding.script_name];
  return [];
}

function bindsTo(settings: Settings, members: Set<string>): boolean {
  return bindingsOf(settings).some((binding) => workerTargets(binding).some((target) => members.has(target)));
}

function memberQueues(members: Set<string>, settings: Map<string, Settings>): Set<string> {
  const queues = new Set<string>();
  for (const name of members) {
    for (const queue of queueNames(settings.get(name) ?? {})) queues.add(queue);
  }
  return queues;
}

function resourceKey(kind: string, id: string | undefined): string | null {
  const value = id?.trim();
  return value ? `${kind}:${value}` : null;
}

function resourceKeys(settings: Settings): string[] {
  const keys: string[] = [];
  for (const binding of bindingsOf(settings)) {
    let key: string | null = null;
    switch (binding.type) {
      case "d1":
        key = resourceKey("d1", binding.database_id || binding.id);
        break;
      case "r2_bucket":
        key = resourceKey("r2", binding.bucket_name);
        break;
      case "kv_namespace":
        key = resourceKey("kv", binding.namespace_id);
        break;
      case "hyperdrive":
        key = resourceKey("hyperdrive", binding.id);
        break;
      case "vectorize":
        key = resourceKey("vectorize", binding.index_name);
        break;
      default:
        break;
    }
    if (key) keys.push(key);
  }
  return keys;
}

function memberResources(members: Set<string>, settings: Map<string, Settings>): Set<string> {
  const resources = new Set<string>();
  for (const name of members) {
    for (const key of resourceKeys(settings.get(name) ?? {})) resources.add(key);
  }
  return resources;
}

function sharesResources(settings: Settings, resources: Set<string>): boolean {
  return resourceKeys(settings).some((key) => resources.has(key));
}

// Project members = selected Worker plus anyone who binds, shares a queue, or shares D1/R2/KV/etc.
// toward that set, transitively. Outbound service targets of the primary are shown but are not hubs.
export function connectedWorkerNames(primary: string, settings: Iterable<readonly [string, Settings]>): string[] {
  const map = settings instanceof Map ? settings : new Map(settings);
  const members = new Set<string>([primary]);
  let changed = true;
  while (changed) {
    changed = false;
    const queues = memberQueues(members, map);
    const resources = memberResources(members, map);
    for (const [name, row] of map) {
      if (members.has(name)) continue;
      const inbound = bindsTo(row, members);
      const sharedQueue = [...queueNames(row)].some((queue) => queues.has(queue));
      const sharedResource = sharesResources(row, resources);
      if (!inbound && !sharedQueue && !sharedResource) continue;
      members.add(name);
      changed = true;
    }
  }
  const connected = [...members];
  for (const binding of bindingsOf(map.get(primary) ?? {})) {
    for (const target of workerTargets(binding)) {
      if (!connected.includes(target)) connected.push(target);
    }
  }
  return connected;
}

function toBinding(binding: Binding, names: Map<string, string>): ScanBinding {
  const described = describeBinding(binding, names);
  return {
    type: isGatewayBinding(binding) ? "ai_gateway" : binding.type || "unknown",
    variable: binding.name || described.resourceName || described.resourceId,
    resourceId: described.resourceId,
    resourceName: described.resourceName,
  };
}

function describeBinding(binding: Binding, names: Map<string, string>): { resourceId: string; resourceName: string } {
  const variable = binding.name || "";
  const looked = lookedUpName(binding, names);
  switch (binding.type) {
    case "d1":
      return pair(binding.database_id || binding.id, looked || variable);
    case "kv_namespace":
      return pair(binding.namespace_id, looked || variable);
    case "hyperdrive":
      return pair(binding.id, looked || variable);
    case "r2_bucket":
      return pair(binding.bucket_name, binding.bucket_name || variable);
    case "queue":
      return pair(binding.queue_name, binding.queue_name || variable);
    case "service":
    case "service_namespace":
      return pair(binding.service, binding.service || variable);
    case "durable_object_namespace":
      return pair(binding.class_name || binding.script_name, binding.class_name || binding.script_name || variable);
    case "ai_search":
      return pair(binding.instance_name || binding.namespace, binding.instance_name || binding.namespace || variable);
    case "ai_search_namespace":
    case "messaging":
    case "artifacts":
    case "dispatch_namespace":
      return pair(binding.namespace, binding.namespace || variable);
    case "analytics_engine":
      return pair(binding.dataset, binding.dataset || variable);
    case "pipelines":
      return pair(binding.pipeline, binding.pipeline || variable);
    case "k2":
      return pair(binding.stream, variable);
    case "ai":
      return pair(variable, variable);
    case "vectorize":
      return pair(binding.index_name, binding.index_name || variable);
    case "workflow":
      return pair(binding.workflow_name, binding.workflow_name || variable);
    case "mtls_certificate":
      return pair(binding.certificate_id, variable);
    case "secrets_store_secret":
      return pair([binding.store_id, binding.secret_name].filter(Boolean).join(":"), binding.secret_name || variable);
    case "flagship":
      return pair(binding.app_id, variable);
    case "ratelimit":
      return pair(binding.namespace_id == null ? undefined : String(binding.namespace_id), variable);
    case "vpc_service":
      return pair(binding.service_id, variable);
    case "vpc_network":
      return pair(binding.network_id || binding.tunnel_id, variable);
    case "data_blob":
    case "text_blob":
    case "wasm_module":
      return pair(binding.part, binding.part || variable);
    case "inherit":
      return pair(binding.version_id || variable, binding.old_name || variable);
    case "plain_text":
      if (isGatewayBinding(binding)) return pair(binding.text ?? "", binding.name || "AI Gateway");
      return pair(binding.name, binding.name);
    default:
      return pair(variable, variable);
  }
}

function pair(id: string | undefined, name: string | undefined): { resourceId: string; resourceName: string } {
  const resourceName = name || id || "";
  return { resourceId: id || resourceName, resourceName };
}

const GATEWAY_URL = /^https:\/\/gateway\.ai\.cloudflare\.com\/v1\//;

function isGatewayBinding(binding: Binding): boolean {
  return binding.type === "plain_text" && typeof binding.text === "string" && GATEWAY_URL.test(binding.text);
}

function lookedUpName(binding: Binding, names: Map<string, string>): string | undefined {
  const id = binding.namespace_id || binding.database_id || binding.id;
  const found = id ? names.get(id) : undefined;
  return found && found !== id ? found : undefined;
}

// Cloudflare error 10222: the Worker exists but has no versions (preview-only). Settings are empty, not a failure.
export const NO_VERSIONS_CODE = 10222;

async function readPrimarySettings(token: string, accountId: string, scriptName: string): Promise<{ settings: Settings; previewOnly: boolean }> {
  const response = await cfStatus<{ result?: Settings; errors?: { code?: number }[] }>(
    token,
    "GET",
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/settings`,
  );
  if (response.status === 200) return { settings: response.body?.result ?? {}, previewOnly: false };
  if ((response.body?.errors ?? []).some((error) => error.code === NO_VERSIONS_CODE)) {
    return { settings: await newestPreviewSettings(token, accountId, scriptName), previewOnly: true };
  }
  throw new Error("cloudflare_request_failed");
}

// A preview-only Worker has no production settings. Use the newest preview deployment's bindings so
// inspector panes (which resolve resources from this scan) still find D1, KV, queues, and the rest.
async function newestPreviewSettings(token: string, accountId: string, scriptName: string): Promise<Settings> {
  const base = `/accounts/${accountId}/workers/workers/${encodeURIComponent(scriptName)}/previews`;
  const listed = await cfStatus<{ result?: unknown }>(token, "GET", base);
  if (listed.status !== 200) return {};
  const rows = listResult<{ id?: string; name?: string; updated_on?: string; created_on?: string }>(listed.body?.result, "previews");
  const newest = rows
    .filter((row) => row.id || row.name)
    .sort((a, b) => Date.parse(b.updated_on || b.created_on || "") - Date.parse(a.updated_on || a.created_on || ""))[0];
  if (!newest) return {};
  const deployments = await cfStatus<{ result?: unknown }>(token, "GET", `${base}/${encodeURIComponent(newest.id || newest.name || "")}/deployments`);
  if (deployments.status !== 200) return {};
  const latest = listResult<{ compatibility_date?: string; env?: Record<string, Binding> }>(deployments.body?.result, "deployments")[0];
  if (!latest) return {};
  const bindings = Object.entries(latest.env ?? {}).map(([name, binding]) => ({ ...binding, name: binding.name || name }));
  return { bindings, compatibility_date: latest.compatibility_date };
}

function listResult<T>(result: unknown, key: string): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as Record<string, unknown>)[key])) return (result as Record<string, T[]>)[key] ?? [];
  return [];
}

async function readSettings(token: string, accountId: string, scriptName: string): Promise<Settings> {
  const body = await cfGet<{ result?: Settings }>(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/settings`);
  return body.result ?? {};
}

async function readSchedules(token: string, accountId: string, scripts: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  for (let i = 0; i < scripts.length; i += 5) {
    const chunk = scripts.slice(i, i + 5);
    const rows = await Promise.all(chunk.map(async (name) => [name, await readScriptSchedules(token, accountId, name)] as const));
    for (const [name, crons] of rows) map.set(name, crons);
  }
  return map;
}

async function readScriptSchedules(token: string, accountId: string, scriptName: string): Promise<string[]> {
  const response = await cfStatus<{ result?: unknown }>(
    token,
    "GET",
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/schedules`,
  );
  if (response.status !== 200) return [];
  return cronExpressions(response.body?.result);
}

function cronExpressions(result: unknown): string[] {
  const rows = Array.isArray(result)
    ? result
    : result && typeof result === "object" && Array.isArray((result as { schedules?: unknown }).schedules)
      ? ((result as { schedules: unknown[] }).schedules ?? [])
      : [];
  const seen = new Set<string>();
  const crons: string[] = [];
  for (const row of rows) {
    const value = typeof row === "string" ? row : row && typeof row === "object" ? String((row as { cron?: unknown }).cron ?? "") : "";
    const cron = value.trim();
    if (!cron || seen.has(cron)) continue;
    seen.add(cron);
    crons.push(cron);
  }
  return crons;
}

function scriptHandlers(row: ScriptRow | undefined): string[] | null {
  if (!row || !Array.isArray(row.handlers)) return null;
  const seen = new Set<string>();
  const handlers: string[] = [];
  for (const item of row.handlers) {
    if (typeof item !== "string") continue;
    const name = item.trim().toLowerCase();
    if (!name || name.length > 40 || seen.has(name)) continue;
    seen.add(name);
    handlers.push(name);
  }
  return handlers;
}

async function resourceNames(token: string, accountId: string, bindings: Binding[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  await Promise.all(
    bindings.map(async (binding) => {
      const id = binding.namespace_id || binding.database_id || binding.id;
      if (!id || names.has(id)) return;
      try {
        if (binding.type === "d1") {
          const body = await cfGet<{ result?: { name?: string } }>(token, `/accounts/${accountId}/d1/database/${id}`);
          if (body.result?.name) names.set(id, body.result.name);
        } else if (binding.type === "kv_namespace") {
          const body = await cfGet<{ result?: { title?: string } }>(token, `/accounts/${accountId}/storage/kv/namespaces/${id}`);
          if (body.result?.title) names.set(id, body.result.title);
        } else if (binding.type === "hyperdrive") {
          const body = await cfGet<{ result?: { name?: string } }>(token, `/accounts/${accountId}/hyperdrive/configs/${id}`);
          if (body.result?.name) names.set(id, body.result.name);
        }
      } catch {
        // Leave the id unresolved so the card shows the variable, not a raw key.
      }
    }),
  );
  return names;
}

async function readDatabase(token: string, accountId: string, workers: { script: string; bindings: ScanBinding[] }[]): Promise<BoundDatabase[]> {
  const seen = new Map<string, { id: string; name: string; script: string }>();
  for (const worker of workers) {
    for (const binding of worker.bindings) {
      if (binding.type !== "d1" || !binding.resourceId || seen.has(binding.resourceId)) continue;
      seen.set(binding.resourceId, { id: binding.resourceId, name: binding.resourceName, script: worker.script });
    }
  }
  const details = await readDatabaseDetails(token, accountId, [...seen.values()]);
  return details.map((detail) => ({
    id: detail.id,
    name: detail.name,
    script: detail.script,
    fileSize: detail.fileSize,
    jurisdiction: detail.jurisdiction,
    region: detail.region,
  }));
}

export async function readDatabaseDetails(
  token: string,
  accountId: string,
  databases: { id: string; name: string; script: string }[],
): Promise<(BoundDatabase & { ok: boolean })[]> {
  const rows: (BoundDatabase & { ok: boolean })[] = [];
  for (let i = 0; i < databases.length; i += 5) {
    const chunk = databases.slice(i, i + 5);
    rows.push(...(await Promise.all(chunk.map((item) => readOneDatabase(token, accountId, item)))));
  }
  return rows;
}

export function databaseRegion(row: { running_in_region?: string | null } | null | undefined): string | null {
  const region = typeof row?.running_in_region === "string" ? row.running_in_region.trim() : "";
  return region || null;
}

async function readOneDatabase(
  token: string,
  accountId: string,
  item: { id: string; name: string; script: string },
): Promise<BoundDatabase & { ok: boolean }> {
  const empty = { id: item.id, name: item.name, script: item.script, fileSize: null, jurisdiction: null, region: null, ok: false };
  if (item.id.includes("/") || item.id.includes("?")) return empty;
  try {
    const body = await cfGet<{ result?: { name?: string; file_size?: number; jurisdiction?: string; running_in_region?: string } }>(
      token,
      `/accounts/${accountId}/d1/database/${item.id}?fields=name,file_size,jurisdiction,running_in_region`,
    );
    const row = body.result;
    return {
      id: item.id,
      name: row?.name || item.name,
      script: item.script,
      fileSize: typeof row?.file_size === "number" ? row.file_size : null,
      jurisdiction: row?.jurisdiction ?? null,
      region: databaseRegion(row),
      ok: true,
    };
  } catch {
    return empty;
  }
}

const READ_BARS = 10;

type D1ReadRow = { sum?: { readQueries?: number }; dimensions?: { datetimeHour?: string } };

type D1ReadsBody = {
  errors?: unknown[];
  data?: { viewer?: { accounts?: Record<string, D1ReadRow[] | undefined>[] } };
};

export function bucketReads(points: { hour: string; reads: number }[], end: Date): number[] {
  const bars = Array.from({ length: READ_BARS }, () => 0);
  const endMs = end.getTime();
  const startMs = endMs - 24 * 60 * 60 * 1000;
  const span = endMs - startMs;
  for (const point of points) {
    const at = Date.parse(point.hour);
    if (Number.isNaN(at)) continue;
    const index = Math.min(READ_BARS - 1, Math.max(0, Math.floor(((at - startMs) / span) * READ_BARS)));
    bars[index] += point.reads;
  }
  return bars;
}

export async function readDatabaseReads(token: string, accountId: string, ids: string[]): Promise<Map<string, DatabaseReads | null>> {
  const result = new Map<string, DatabaseReads | null>();
  const safe = ids.filter((id) => /^[A-Za-z0-9_-]+$/.test(id)).slice(0, 40);
  for (const id of ids) {
    if (!safe.includes(id)) result.set(id, null);
  }
  if (safe.length === 0) return result;
  const end = new Date();
  const start = new Date(end.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const endIso = end.toISOString();
  const fields = safe
    .map((id, index) => `d${index}: d1AnalyticsAdaptiveGroups(limit: 1000, filter: { datetimeHour_geq: "${start}", datetimeHour_leq: "${endIso}", databaseId: "${id}" }) { sum { readQueries } dimensions { datetimeHour } }`)
    .join("\n");
  const query = `query D1Reads($account: string!) { viewer { accounts(filter: { accountTag: $account }) { ${fields} } } }`;
  const response = await cfStatus<D1ReadsBody>(token, "POST", "/graphql", JSON.stringify({ query, variables: { account: accountId } }));
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || response.body?.errors || !account) {
    for (const id of safe) result.set(id, null);
    return result;
  }
  safe.forEach((id, index) => {
    const rows = account[`d${index}`];
    if (!Array.isArray(rows)) {
      result.set(id, null);
      return;
    }
    const bars = bucketReads(
      rows.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", reads: row.sum?.readQueries ?? 0 })),
      end,
    );
    result.set(id, { total: bars.reduce((sum, value) => sum + value, 0), bars });
  });
  return result;
}

async function readDomains(token: string, accountId: string, scripts: string[]): Promise<{ urls: Scan["urls"]; routes: BareRoute[] }> {
  try {
    const body = await cfGet<{ result?: { hostname?: string; service?: string; enabled?: boolean; previews_enabled?: boolean; environment?: string }[] }>(
      token,
      `/accounts/${accountId}/workers/domains`,
    );
    const rows = (body.result ?? []).filter((row) => row.hostname && row.service && scripts.includes(row.service));
    const urls: Scan["urls"] = [];
    const routes: BareRoute[] = [];
    for (const row of rows) {
      const host = row.hostname as string;
      const script = row.service as string;
      const enabled = row.enabled !== false;
      const preview = `*.${host}`;
      const env = envName(row.environment);
      urls.push(
        { label: host, href: `https://${host}`, script, env, enabled },
        { label: preview, href: "", script, env: "Preview", enabled: row.previews_enabled === true },
      );
      routes.push(
        { address: host, type: "Custom domain", target: script, env, enabled },
        { address: preview, type: "Custom domain", target: script, env: "Preview", enabled: row.previews_enabled === true },
      );
    }
    return { urls, routes };
  } catch {
    return { urls: [], routes: [] };
  }
}

async function workersDev(token: string, accountId: string, scripts: string[]): Promise<{ urls: Scan["urls"]; routes: BareRoute[] }> {
  try {
    const account = await cfGet<{ result?: { subdomain?: string } }>(token, `/accounts/${accountId}/workers/subdomain`);
    const subdomain = account.result?.subdomain;
    if (!subdomain) return { urls: [], routes: [] };
    const urls: Scan["urls"] = [];
    const routes: BareRoute[] = [];
    for (const script of scripts) {
      try {
        const body = await cfGet<{ result?: { enabled?: boolean; previews_enabled?: boolean } }>(
          token,
          `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/subdomain`,
        );
        const enabled = body.result?.enabled === true;
        const host = `${script}.${subdomain}.workers.dev`;
        const preview = `*-${script}.${subdomain}.workers.dev`;
        urls.push(
          { label: host, href: `https://${host}`, script, env: "Production", enabled },
          { label: preview, href: "", script, env: "Preview", enabled: body.result?.previews_enabled ?? enabled },
        );
        routes.push(
          { address: host, type: "workers.dev", target: script, env: "Production", enabled },
          { address: preview, type: "workers.dev", target: script, env: "Preview", enabled: body.result?.previews_enabled ?? enabled },
        );
      } catch {
        continue;
      }
    }
    return { urls, routes };
  } catch {
    return { urls: [], routes: [] };
  }
}

async function readRoutes(token: string, accountId: string, scripts: string[]): Promise<{ urls: Scan["urls"]; routes: BareRoute[]; partial: boolean; zones: ZoneRow[] }> {
  try {
    const zones = await cfGet<{ result?: ZoneRow[]; result_info?: { total_count?: number } }>(
      token,
      `/zones?${new URLSearchParams({ "account.id": accountId, per_page: String(ZONE_CAP) }).toString()}`,
    );
    const rows = (zones.result ?? []).slice(0, ZONE_CAP);
    const routes: BareRoute[] = [];
    const urls: Scan["urls"] = [];
    let incomplete = false;
    for (const zone of rows) {
      try {
        const body = await cfGet<{ result?: { pattern?: string; script?: string; environment?: string }[] }>(token, `/zones/${zone.id}/workers/routes`);
        for (const route of body.result ?? []) {
          if (!route.pattern || !route.script || !scripts.includes(route.script)) continue;
          const env = envName(route.environment);
          routes.push({ address: route.pattern, type: "Route", target: route.script, env, enabled: true });
          const host = route.pattern.split("/")[0];
          if (host && !host.includes("*")) urls.push({ label: host, href: `https://${host}`, script: route.script, env, enabled: true });
        }
      } catch {
        incomplete = true;
      }
    }
    const capped = (zones.result_info?.total_count ?? rows.length) > ZONE_CAP;
    return { urls, routes, zones: rows, partial: incomplete || capped };
  } catch {
    return { urls: [], routes: [], zones: [], partial: true };
  }
}

async function readDeploymentMeta(token: string, accountId: string, scriptName: string): Promise<{ version: string | null; deployedOn: string | null }> {
  try {
    const body = await cfGet<{ result?: { deployments?: { created_on?: string; versions?: { version_id?: string }[] }[] } }>(
      token,
      `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/deployments`,
    );
    const latest = body.result?.deployments?.[0];
    return {
      version: latest?.versions?.[0]?.version_id ?? null,
      deployedOn: latest?.created_on ?? null,
    };
  } catch {
    return { version: null, deployedOn: null };
  }
}

async function readDeploymentSource(token: string, accountId: string, scriptName: string): Promise<string | null> {
  try {
    const body = await cfGet<{ result?: { deployments?: { created_on?: string; source?: string; versions?: { version_id?: string }[]; annotations?: Record<string, string> }[] } }>(
      token,
      `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/deployments`,
    );
    const latest = body.result?.deployments?.[0];
    return latest?.annotations?.["workers/repo"] || latest?.annotations?.["repo"] || latest?.source || null;
  } catch {
    return null;
  }
}

type BareRoute = { address: string; type: string; target: string; env: string; enabled: boolean };

function envName(value: string | undefined): string {
  return labelize(value || "production");
}
type ZoneRow = { id: string; name: string; status?: string; paused?: boolean };

function unknownHealth(): { health: Health; healthDetail: string } {
  return { health: "unknown", healthDetail: "No error data" };
}

function routeHosts(routes: BareRoute[]): string[] {
  return [...new Set(routes.map((route) => hostOfAddress(route.address)).filter((host) => host && !host.endsWith(".workers.dev")))];
}

function hostOfAddress(address: string): string {
  return (address.split("/")[0] ?? address).replace(/^\*\./, "").replace(/\*$/, "").toLowerCase();
}

export async function readHealth(token: string, accountId: string, scripts: string[]): Promise<Map<string, { health: Health; healthDetail: string }>> {
  const empty = new Map(scripts.map((script) => [script, unknownHealth()]));
  if (scripts.length === 0) return empty;
  try {
    return await readHealthWindows(token, accountId, scripts, empty);
  } catch {
    return empty;
  }
}

async function readHealthWindows(
  token: string,
  accountId: string,
  scripts: string[],
  empty: Map<string, { health: Health; healthDetail: string }>,
): Promise<Map<string, { health: Health; healthDetail: string }>> {
  const end = new Date();
  const recentStart = new Date(end.getTime() - 15 * 60 * 1000).toISOString();
  const dayStart = new Date(end.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const [recent, day] = await Promise.all([
    invocationErrors(token, accountId, scripts, recentStart, end.toISOString()),
    invocationErrors(token, accountId, scripts, dayStart, end.toISOString()),
  ]);
  if (!recent || !day) return empty;
  const health = new Map<string, { health: Health; healthDetail: string }>();
  for (const script of scripts) {
    const recentErrors = recent.get(script) ?? 0;
    const dayErrors = day.get(script) ?? 0;
    if (recentErrors > 0) {
      health.set(script, { health: "error", healthDetail: `${recentErrors} errors in 15m · ${dayErrors} in 24h` });
    } else if (dayErrors > 0) {
      health.set(script, { health: "stale", healthDetail: `${dayErrors} errors in 24h, none in 15m` });
    } else {
      health.set(script, { health: "ok", healthDetail: "No errors in 24h" });
    }
  }
  return health;
}

async function invocationErrors(token: string, accountId: string, scripts: string[], start: string, end: string): Promise<Map<string, number> | null> {
  const fields = scripts
    .map((script, index) => {
      const safe = script.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      return `s${index}: workersInvocationsAdaptive(limit: 5, filter: { datetime_geq: $start, datetime_leq: $end, scriptName: "${safe}" }) { sum { errors } }`;
    })
    .join("\n");
  const query = `query Health($account: string!, $start: Time!, $end: Time!) {
    viewer {
      accounts(filter: { accountTag: $account }) {
        ${fields}
      }
    }
  }`;
  const response = await cfStatus<{ errors?: unknown[]; data?: { viewer?: { accounts?: Record<string, { sum?: { errors?: number } }[] | undefined>[] } } }>(
    token,
    "POST",
    "/graphql",
    JSON.stringify({ query, variables: { account: accountId, start, end } }),
  );
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || response.body?.errors || !account) return null;
  const counts = new Map<string, number>();
  scripts.forEach((script, index) => {
    const rows = account[`s${index}`];
    const errors = Array.isArray(rows) ? rows.reduce((sum, row) => sum + (row.sum?.errors ?? 0), 0) : 0;
    counts.set(script, errors);
  });
  return counts;
}

type EdgeRoute = Omit<ScanRoute, "waf" | "bots">;

async function enrichRoutes(token: string, accountId: string, known: ZoneRow[], routes: BareRoute[]): Promise<ScanRoute[]> {
  let edge: EdgeRoute[];
  try {
    edge = await enrichRouteRows(token, accountId, known, routes);
  } catch {
    edge = routes.map(blankEdge);
  }
  return withWafBots(token, edge);
}

async function enrichRouteRows(token: string, accountId: string, known: ZoneRow[], routes: BareRoute[]): Promise<EdgeRoute[]> {
  const zones = new Map<string, ZoneRow>();
  for (const zone of known) zones.set(zone.id, zone);
  const byHost = new Map<string, ZoneRow | null>();
  for (const route of routes) {
    if (route.type === "workers.dev") continue;
    const host = hostOfAddress(route.address);
    if (!host || byHost.has(host)) continue;
    byHost.set(host, await findZone(token, accountId, host, zones));
  }
  const used = [...new Set([...byHost.values()].filter((zone): zone is ZoneRow => Boolean(zone)))];
  const settings = new Map<string, Record<string, string>>();
  const records = new Map<string, { name: string; proxied?: boolean }[]>();
  await Promise.all(
    used.map(async (zone) => {
      const [setting, dns] = await Promise.all([
        cfStatus<{ result?: { id?: string; value?: unknown }[] }>(token, "GET", `/zones/${zone.id}/settings`),
        cfStatus<{ result?: { name?: string; proxied?: boolean }[] }>(token, "GET", `/zones/${zone.id}/dns_records?per_page=100`),
      ]);
      const row: Record<string, string> = {};
      for (const item of setting.body?.result ?? []) {
        if (item.id && item.value != null && setting.status === 200) row[item.id] = String(item.value);
      }
      settings.set(zone.id, row);
      if (dns.status === 200) {
        records.set(
          zone.id,
          (dns.body?.result ?? []).filter((item) => item.name).map((item) => ({ name: item.name as string, proxied: item.proxied })),
        );
      }
    }),
  );
  return routes.map((route) => decorateRoute(route, byHost, settings, records));
}

async function findZone(token: string, accountId: string, host: string, known: Map<string, ZoneRow>): Promise<ZoneRow | null> {
  const cached = longestZone(host, [...known.values()]);
  if (cached) return cached;
  const labels = host.split(".");
  for (let i = 0; i < labels.length - 1 && i < 3; i++) {
    const name = labels.slice(i).join(".");
    const response = await cfStatus<{ result?: ZoneRow[] }>(
      token,
      "GET",
      `/zones?${new URLSearchParams({ name, "account.id": accountId, per_page: "1" }).toString()}`,
    );
    const zone = response.body?.result?.[0];
    if (response.status === 200 && zone?.id && zone.name) {
      known.set(zone.id, zone);
      return zone;
    }
  }
  return null;
}

function longestZone(host: string, zones: ZoneRow[]): ZoneRow | null {
  return zones
    .filter((zone) => zone.name && (host === zone.name.toLowerCase() || host.endsWith(`.${zone.name.toLowerCase()}`)))
    .sort((a, b) => b.name.length - a.name.length)[0] ?? null;
}

function blankEdge(route: BareRoute): EdgeRoute {
  return {
    ...route,
    cdn: route.type === "workers.dev" ? "Workers.dev" : "Unavailable",
    zone: "Unavailable",
    zoneId: "",
    zoneName: "",
    ssl: "Unavailable",
    https: "Unavailable",
    minTls: "Unavailable",
  };
}

function decorateRoute(
  route: BareRoute,
  zones: Map<string, ZoneRow | null>,
  settings: Map<string, Record<string, string>>,
  records: Map<string, { name: string; proxied?: boolean }[]>,
): EdgeRoute {
  if (route.type === "workers.dev") return blankEdge(route);
  const zone = zones.get(hostOfAddress(route.address)) ?? null;
  if (!zone) return blankEdge(route);
  const setting = settings.get(zone.id) ?? {};
  const rows = records.get(zone.id);
  return {
    ...route,
    cdn: cdnLabel(hostOfAddress(route.address), rows, setting.development_mode),
    zone: zone.paused ? "Paused" : zone.status ? capitalize(zone.status) : "Unavailable",
    zoneId: zone.id,
    zoneName: zone.name,
    ssl: sslLabel(setting.ssl),
    https: onOff(setting.always_use_https),
    minTls: setting.min_tls_version || "Unavailable",
  };
}

async function withWafBots(token: string, routes: EdgeRoute[]): Promise<ScanRoute[]> {
  const zoneIds = [...new Set(routes.map((route) => route.zoneId).filter((id) => id.length > 0))];
  const waf = new Map<string, string>();
  const bots = new Map<string, string>();
  await Promise.all(
    zoneIds.map(async (zoneId) => {
      const [wafStatus, botsStatus] = await Promise.all([readManagedWaf(token, zoneId), readBotStatus(token, zoneId)]);
      waf.set(zoneId, wafStatus);
      bots.set(zoneId, botsStatus);
    }),
  );
  return routes.map((route) => ({ ...route, ...wafBotsFor(route, waf.get(route.zoneId), bots.get(route.zoneId)) }));
}

function wafBotsFor(route: EdgeRoute, zoneWaf: string | undefined, zoneBots: string | undefined): { waf: string; bots: string } {
  if (route.type === "workers.dev" || route.cdn === "Workers.dev") return { waf: "N/A", bots: "N/A" };
  if (route.cdn === "DNS only" || route.cdn.startsWith("DNS only")) return { waf: "N/A", bots: "N/A" };
  if (!route.zoneId) return { waf: "Unavailable", bots: "Unavailable" };
  return { waf: zoneWaf ?? "Unavailable", bots: zoneBots ?? "Unavailable" };
}

async function readManagedWaf(token: string, zoneId: string): Promise<string> {
  try {
    const response = await cfStatus<{ result?: { rules?: { action?: string; enabled?: boolean }[] } }>(
      token,
      "GET",
      `/zones/${zoneId}/rulesets/phases/http_request_firewall_managed/entrypoint`,
    );
    return managedWafLabel(response.status, response.body);
  } catch {
    return "Unavailable";
  }
}

type BotConfig = {
  fight_mode?: boolean;
  enable_js?: boolean;
  using_latest_model?: boolean;
  sbfm_definitely_automated?: string;
  sbfm_likely_automated?: string;
  sbfm_verified_bots?: string;
  sbfm_static_resource_protection?: boolean;
};

async function readBotStatus(token: string, zoneId: string): Promise<string> {
  try {
    const response = await cfStatus<{ result?: BotConfig }>(token, "GET", `/zones/${zoneId}/bot_management`);
    return botsLabel(response.status, response.body?.result);
  } catch {
    return "Unavailable";
  }
}

function botsLabel(status: number, config: BotConfig | undefined): string {
  if (status !== 200 || !config) return "Unavailable";
  if (config.fight_mode === true || paidBotOn(config)) return "On";
  if (config.fight_mode === false) return "Off";
  return "Unavailable";
}

function paidBotOn(config: BotConfig): boolean {
  if (config.enable_js === true || config.using_latest_model === true || config.sbfm_static_resource_protection === true) return true;
  return [config.sbfm_definitely_automated, config.sbfm_likely_automated, config.sbfm_verified_bots].some((value) => value === "block" || value === "managed_challenge" || value === "challenge");
}

function cdnLabel(host: string, rows: { name: string; proxied?: boolean }[] | undefined, developmentMode: string | undefined): string {
  if (!rows) return "Unavailable";
  const exact = rows.filter((row) => row.name.toLowerCase() === host);
  const wild = rows.filter((row) => row.name.startsWith("*.") && host.endsWith(row.name.slice(1).toLowerCase()));
  const found = exact.length > 0 ? exact : wild;
  if (found.length === 0) return "Unavailable";
  const base = found.some((row) => row.proxied) ? "Proxied" : "DNS only";
  return developmentMode === "on" ? `${base} · cache bypass` : base;
}

function sslLabel(value: string | undefined): string {
  if (value === "strict") return "Full (strict)";
  if (value === "full") return "Full";
  if (value === "flexible") return "Flexible";
  if (value === "off") return "Off";
  return value ? capitalize(value) : "Unavailable";
}

function onOff(value: string | undefined): string {
  if (value === "on") return "On";
  if (value === "off") return "Off";
  return "Unavailable";
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

const RULE_PHASES = [
  ["http_request_dynamic_redirect", "Redirect"],
  ["http_config_settings", "Configuration"],
  ["http_request_origin", "Origin"],
  ["http_request_cache_settings", "Cache"],
] as const;
// http_request_firewall_managed is the Defaults WAF switch, not a Rules row.
// http_request_firewall_custom stays out of this editor.

type RulePhase = (typeof RULE_PHASES)[number][1];

type CfRule = {
  id?: string;
  description?: string;
  ref?: string;
  enabled?: boolean;
  expression?: string;
  action?: string;
  action_parameters?: Record<string, unknown>;
};

type HostSet = { exact: string[]; suffixes: string[]; anyHost: boolean };

type HostOp = "eq" | "ne" | "contains" | "wildcard" | "in" | "starts_with" | "ends_with";

type Ast =
  | { kind: "bool"; value: boolean }
  | { kind: "unknown" }
  | { kind: "host"; op: HostOp; values: string[] }
  | { kind: "not"; expr: Ast }
  | { kind: "and" | "or"; exprs: Ast[] };

// Empty and unparseable filters stay visible. A parsed filter is dropped only when it cannot match a scanned host.
async function readZoneRules(token: string, zones: LiveZone[], discoveryPartial: boolean): Promise<ZoneRules> {
  if (zones.length === 0) return { reconnect: false, partial: discoveryPartial, rules: [] };
  let partial = discoveryPartial;
  let reconnect = false;
  const rules: ZoneRule[] = [];
  await Promise.all(
    zones.map(async (zone) => {
      const set = hostSetOf(zone);
      for (const [phase, label] of RULE_PHASES) {
        const response = await cfStatus<{ result?: { id?: string; rules?: CfRule[] } }>(
          token,
          "GET",
          `/zones/${encodeURIComponent(zone.zoneId)}/rulesets/phases/${phase}/entrypoint`,
        ).catch(() => null);
        if (reconnect) return;
        if (!response) {
          partial = true;
          continue;
        }
        if (response.status === 401 || response.status === 403) {
          reconnect = true;
          return;
        }
        if (response.status === 404) continue;
        if (response.status !== 200 || !response.body?.result) {
          partial = true;
          continue;
        }
        const rulesetId = response.body.result.id ?? "";
        const found = await flattenRules(token, zone, label, rulesetId, response.body.result.rules ?? [], "", set, 0, new Set());
        if (found.reconnect) {
          reconnect = true;
          return;
        }
        if (found.partial) partial = true;
        rules.push(...found.rules);
      }
    }),
  );
  if (reconnect) return { reconnect: true, partial: true, rules: [] };
  const order: Record<RulePhase, number> = { Redirect: 0, Configuration: 1, Origin: 2, Cache: 3 };
  rules.sort((a, b) => order[a.phase] - order[b.phase] || a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name));
  return { reconnect: false, partial, rules };
}

async function flattenRules(
  token: string,
  zone: LiveZone,
  phase: RulePhase,
  rulesetId: string,
  rules: CfRule[],
  parentExpression: string,
  set: HostSet,
  depth: number,
  seen: Set<string>,
): Promise<{ reconnect: boolean; partial: boolean; rules: ZoneRule[] }> {
  const rows: ZoneRule[] = [];
  let partial = false;
  // Disabled rules stay listed so the Host pane can show them and re-enable them.
  for (const [index, rule] of rules.entries()) {
    const expression = andExpressions(parentExpression, rule.expression);
    if (rule.action === "execute") {
      // A disabled execute rule contributes nothing, and it is not a writable row.
      if (rule.enabled === false) continue;
      const id = executedRulesetId(rule.action_parameters);
      if (!id || seen.has(id) || depth >= 2) {
        partial = true;
        const scope = expressionScope(expression, set, zone.zoneName);
        if (scope.include) rows.push(zoneRule(rule, phase, index, rulesetId, zone.zoneId, scope.scope, "Runs another ruleset"));
        continue;
      }
      seen.add(id);
      const response = await cfStatus<{ result?: { id?: string; rules?: CfRule[] } }>(
        token,
        "GET",
        `/zones/${encodeURIComponent(zone.zoneId)}/rulesets/${encodeURIComponent(id)}`,
      ).catch(() => null);
      if (!response) {
        partial = true;
        const scope = expressionScope(expression, set, zone.zoneName);
        if (scope.include) rows.push(zoneRule(rule, phase, index, rulesetId, zone.zoneId, scope.scope, "Runs another ruleset"));
        continue;
      }
      if (response.status === 401 || response.status === 403) return { reconnect: true, partial: true, rules: [] };
      if (response.status !== 200 || !response.body?.result) {
        partial = true;
        const scope = expressionScope(expression, set, zone.zoneName);
        if (scope.include) rows.push(zoneRule(rule, phase, index, rulesetId, zone.zoneId, scope.scope, "Runs another ruleset"));
        continue;
      }
      const child = await flattenRules(
        token,
        zone,
        phase,
        response.body.result.id ?? id,
        response.body.result.rules ?? [],
        expression,
        set,
        depth + 1,
        seen,
      );
      if (child.reconnect) return child;
      if (child.partial) partial = true;
      rows.push(...child.rules);
      continue;
    }
    const scope = expressionScope(expression, set, zone.zoneName);
    if (!scope.include) continue;
    rows.push(zoneRule(rule, phase, index, rulesetId, zone.zoneId, scope.scope, ruleSummary(phase, rule)));
  }
  return { reconnect: false, partial, rules: rows };
}

function zoneRule(
  rule: CfRule,
  phase: RulePhase,
  index: number,
  rulesetId: string,
  zoneId: string,
  scope: string,
  summary: string,
): ZoneRule {
  const named = rule.description?.trim() || rule.ref?.trim();
  return {
    name: named || `${phase} rule ${index + 1}`,
    phase,
    summary,
    scope,
    flarepunk: isFlarepunkRule(rule),
    id: rule.id,
    rulesetId: rulesetId || undefined,
    zoneId,
    enabled: rule.enabled !== false,
    expression: rule.expression,
  };
}

function executedRulesetId(params: Record<string, unknown> | undefined): string {
  if (!params) return "";
  if (typeof params.id === "string") return params.id;
  if (typeof params.ruleset === "string") return params.ruleset;
  return "";
}

function andExpressions(parent: string, child: string | undefined): string {
  const left = parent.trim();
  const right = (child ?? "").trim();
  if (!left) return right;
  if (!right) return left;
  return `(${left}) and (${right})`;
}

function hostSetOf(zone: LiveZone): HostSet {
  const exact = [...new Set(zone.hosts.map(normHost).filter(Boolean))];
  const suffixes = [...new Set(zone.wildcards.map((item) => item.trim().toLowerCase()).filter((item) => item && item !== "*"))];
  return { exact, suffixes, anyHost: zone.wildcards.includes("*") };
}

function expressionScope(expression: string, set: HostSet, zoneName: string): { include: boolean; scope: string } {
  const trimmed = expression.trim();
  const zoneLabel = zoneWideLabel(zoneName);
  if (!trimmed) return { include: true, scope: zoneLabel };
  if (set.exact.length === 0 && set.suffixes.length === 0 && !set.anyHost) return { include: true, scope: zoneLabel };
  const ast = parseExpression(trimmed);
  if (!ast) return { include: true, scope: zoneLabel };
  if (!judge(ast, set).possible) return { include: false, scope: "" };
  const matched = set.exact.filter((host) => judge(ast, { exact: [host], suffixes: [], anyHost: false }).possible);
  if (matched.length > 0 && set.suffixes.length === 0 && !set.anyHost) return { include: true, scope: matched.join(", ") };
  if (matched.length > 0 && !set.anyHost && set.suffixes.length === 0) return { include: true, scope: matched.join(", ") };
  const literals = hostLiterals(ast).filter((host) => hostInSet(host, set));
  if (literals.length > 0 && matched.length === 0) return { include: true, scope: literals.join(", ") };
  if (matched.length > 0 && literals.length === 0 && set.suffixes.length === 0) return { include: true, scope: matched.join(", ") };
  if (matched.length > 0) return { include: true, scope: matched.join(", ") };
  return { include: true, scope: zoneName.trim() || zoneLabel };
}

function zoneWideLabel(zoneName: string): string {
  const name = zoneName.trim();
  return name ? `${name} · matches this zone` : "matches this zone";
}

function hostInSet(host: string, set: HostSet): boolean {
  if (set.anyHost) return true;
  if (set.exact.includes(host)) return true;
  return set.suffixes.some((suffix) => matchesSuffix(host, suffix));
}

// True only when every request the expression can match has a host in `hosts`.
// Empty, host-free, or unparseable expressions are not locked, so they stay shared (read-only).
export function expressionLockedToHosts(expression: string, hosts: string[]): boolean {
  const exact = [...new Set(hosts.map(normHost).filter(Boolean))];
  const trimmed = expression.trim();
  if (!trimmed || exact.length === 0) return false;
  const ast = parseExpression(trimmed);
  if (!ast) return false;
  return lockedToHosts(ast, exact);
}

function lockedToHosts(ast: Ast, hosts: string[]): boolean {
  if (ast.kind === "host") {
    if (ast.op !== "eq" && ast.op !== "in") return false;
    const values = ast.values.map(normHost).filter(Boolean);
    return values.length > 0 && values.every((value) => hosts.includes(value));
  }
  if (ast.kind === "and") return ast.exprs.some((expr) => lockedToHosts(expr, hosts));
  if (ast.kind === "or") return ast.exprs.every((expr) => lockedToHosts(expr, hosts));
  // `not`, bare booleans, and unknown fields can match any host.
  return false;
}

function hostLiterals(ast: Ast): string[] {
  if (ast.kind === "host" && (ast.op === "eq" || ast.op === "in")) return ast.values.map(normHost).filter(Boolean);
  if (ast.kind === "not") return [];
  if (ast.kind === "and" || ast.kind === "or") return ast.exprs.flatMap(hostLiterals);
  return [];
}

function judge(ast: Ast, set: HostSet): { possible: boolean; necessary: boolean } {
  if (ast.kind === "bool") return { possible: ast.value, necessary: ast.value };
  if (ast.kind === "unknown") return { possible: true, necessary: false };
  if (ast.kind === "not") {
    const inner = judge(ast.expr, set);
    return { possible: !inner.necessary, necessary: !inner.possible };
  }
  if (ast.kind === "and" || ast.kind === "or") {
    const parts = ast.exprs.map((expr) => judge(expr, set));
    if (ast.kind === "and") {
      return { possible: parts.every((part) => part.possible), necessary: parts.every((part) => part.necessary) };
    }
    return { possible: parts.some((part) => part.possible), necessary: parts.some((part) => part.necessary) };
  }
  if (ast.kind === "host") return judgeHost(ast, set);
  return { possible: true, necessary: false };
}

function judgeHost(atom: Extract<Ast, { kind: "host" }>, set: HostSet): { possible: boolean; necessary: boolean } {
  const possible = set.exact.some((host) => atomTrue(atom, host)) || set.suffixes.some((suffix) => suffixPossible(atom, suffix)) || (set.anyHost && anyHostPossible(atom));
  let necessary = false;
  if (!set.anyHost && set.suffixes.length === 0 && set.exact.length > 0) {
    necessary = set.exact.every((host) => atomTrue(atom, host));
  }
  return { possible, necessary };
}

function atomTrue(atom: Extract<Ast, { kind: "host" }>, host: string): boolean {
  const values = atom.values.map(normHost);
  if (atom.op === "eq" || atom.op === "in") return values.includes(host);
  if (atom.op === "ne") return values.every((value) => value !== host);
  if (atom.op === "contains") return values.some((value) => host.includes(value));
  if (atom.op === "starts_with") return values.some((value) => host.startsWith(value));
  if (atom.op === "ends_with") return values.some((value) => host.endsWith(value));
  return values.some((value) => wildcardMatch(value, host));
}

function anyHostPossible(atom: Extract<Ast, { kind: "host" }>): boolean {
  if (atom.op === "ne") return true;
  return atom.values.some((value) => value.length > 0 && !/[\s/]/.test(value));
}

function suffixPossible(atom: Extract<Ast, { kind: "host" }>, suffix: string): boolean {
  const values = atom.values.map(normHost);
  if (atom.op === "eq" || atom.op === "in") return values.some((value) => matchesSuffix(value, suffix));
  if (atom.op === "ne") return true;
  if (atom.op === "ends_with") return values.some((value) => !value || suffix.endsWith(value) || value.endsWith(suffix) || value.endsWith(suffix.replace(/^\./, "")));
  if (atom.op === "wildcard") return values.some((value) => wildcardPossible(value, suffix));
  return values.some((value) => !value || !/[\s/\\]/.test(value));
}

function matchesSuffix(host: string, suffix: string): boolean {
  if (!suffix) return false;
  return host.endsWith(suffix) && host.length > suffix.length;
}

function wildcardPossible(pattern: string, suffix: string): boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) return matchesSuffix(pattern, suffix);
  const tail = pattern.slice(pattern.lastIndexOf("*") + 1).replace(/\?/g, "");
  if (!tail) return true;
  const zone = suffix.replace(/^\./, "");
  return suffix.endsWith(tail) || tail.endsWith(suffix) || tail.endsWith(zone) || matchesSuffix(tail, suffix);
}

function wildcardMatch(pattern: string, host: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(host);
}

function normHost(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

type Token = { t: "lp" | "rp" | "lb" | "rb" | "comma" } | { t: "word" | "string" | "number" | "index"; value: string };

function parseExpression(input: string): Ast | null {
  const tokens = tokenize(input);
  if (!tokens) return null;
  let index = 0;
  const peek = () => tokens[index];
  const eat = () => tokens[index++];
  const word = (token: Token | undefined) => (token && "value" in token ? token.value.toLowerCase() : "");
  const parseOr = (): Ast | null => {
    const left = parseAnd();
    if (!left) return null;
    const parts = [left];
    while (word(peek()) === "or") {
      eat();
      const right = parseAnd();
      if (!right) return null;
      parts.push(right);
    }
    return parts.length === 1 ? left : { kind: "or", exprs: parts };
  };
  const parseAnd = (): Ast | null => {
    const left = parseNot();
    if (!left) return null;
    const parts = [left];
    while (word(peek()) === "and") {
      eat();
      const right = parseNot();
      if (!right) return null;
      parts.push(right);
    }
    return parts.length === 1 ? left : { kind: "and", exprs: parts };
  };
  const parseNot = (): Ast | null => {
    if (word(peek()) === "not") {
      eat();
      const inner = parseNot();
      if (!inner) return null;
      return { kind: "not", expr: inner };
    }
    return parsePrimary();
  };
  const parsePrimary = (): Ast | null => {
    const current = peek();
    if (!current) return null;
    if (current.t === "lp") {
      eat();
      const inner = parseOr();
      if (!inner || peek()?.t !== "rp") return null;
      eat();
      return inner;
    }
    if (current.t === "word" && current.value.toLowerCase() === "true") {
      eat();
      return { kind: "bool", value: true };
    }
    if (current.t === "word" && current.value.toLowerCase() === "false") {
      eat();
      return { kind: "bool", value: false };
    }
    if (current.t === "word" && (current.value.toLowerCase() === "starts_with" || current.value.toLowerCase() === "ends_with")) {
      const op = current.value.toLowerCase() as "starts_with" | "ends_with";
      eat();
      if (peek()?.t !== "lp") return null;
      eat();
      const field = parseField();
      if (!field || peek()?.t !== "comma") return null;
      eat();
      const value = parseValue();
      if (value == null || peek()?.t !== "rp") return null;
      eat();
      if (!field.host) return { kind: "unknown" };
      return { kind: "host", op, values: [value] };
    }
    const field = parseField();
    if (!field) return null;
    const opToken = peek();
    if (!opToken || opToken.t !== "word") return null;
    const op = opToken.value.toLowerCase();
    if (!isHostOp(op) && op !== "matches") return null;
    eat();
    if (op === "in") {
      const values = parseSet();
      if (!values) return null;
      if (!field.host) return { kind: "unknown" };
      return { kind: "host", op: "in", values };
    }
    const value = parseValue();
    if (value == null) return null;
    if (!field.host || !isHostOp(op)) return { kind: "unknown" };
    return { kind: "host", op, values: [value] };
  };
  const parseField = (): { host: boolean } | null => {
    const current = peek();
    if (!current || current.t !== "word") return null;
    eat();
    let name = current.value.toLowerCase();
    while (peek()?.t === "index") {
      const indexToken = eat();
      name += indexToken && "value" in indexToken ? indexToken.value.toLowerCase() : "";
    }
    return { host: name === "http.host" || name.includes('["host"]') || name.includes("[host]") };
  };
  const parseValue = (): string | null => {
    const current = peek();
    if (!current) return null;
    if (current.t === "string" || current.t === "number" || current.t === "word") {
      eat();
      return current.value;
    }
    return null;
  };
  const parseSet = (): string[] | null => {
    if (peek()?.t !== "lb") return null;
    eat();
    const values: string[] = [];
    if (peek()?.t === "rb") {
      eat();
      return values;
    }
    while (true) {
      const value = parseValue();
      if (value == null) return null;
      values.push(value);
      if (peek()?.t === "comma") {
        eat();
        continue;
      }
      if (peek()?.t === "rb") {
        eat();
        return values;
      }
      if (peek()?.t === "string" || peek()?.t === "number" || peek()?.t === "word") continue;
      return null;
    }
  };
  const ast = parseOr();
  if (!ast || index !== tokens.length) return null;
  return ast;
}

function isHostOp(value: string): value is HostOp {
  return value === "eq" || value === "ne" || value === "contains" || value === "wildcard" || value === "in" || value === "starts_with" || value === "ends_with";
}

function tokenize(input: string): Token[] | null {
  const tokens: Token[] = [];
  let index = 0;
  while (index < input.length) {
    const ch = input[index] ?? "";
    if (ch === " " || ch === "\n" || ch === "\t" || ch === "\r") {
      index += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ t: "lp" });
      index += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ t: "rp" });
      index += 1;
      continue;
    }
    if (ch === "{") {
      tokens.push({ t: "lb" });
      index += 1;
      continue;
    }
    if (ch === "}") {
      tokens.push({ t: "rb" });
      index += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ t: "comma" });
      index += 1;
      continue;
    }
    if (ch === "[") {
      const end = input.indexOf("]", index);
      if (end < 0) return null;
      tokens.push({ t: "index", value: input.slice(index, end + 1) });
      index = end + 1;
      continue;
    }
    if (ch === '"') {
      let cursor = index + 1;
      let value = "";
      while (cursor < input.length) {
        if (input[cursor] === "\\") {
          value += input[cursor + 1] ?? "";
          cursor += 2;
          continue;
        }
        if (input[cursor] === '"') break;
        value += input[cursor] ?? "";
        cursor += 1;
      }
      if (input[cursor] !== '"') return null;
      tokens.push({ t: "string", value });
      index = cursor + 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let cursor = index;
      while (cursor < input.length && /[0-9.]/.test(input[cursor] ?? "")) cursor += 1;
      tokens.push({ t: "number", value: input.slice(index, cursor) });
      index = cursor;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let cursor = index;
      while (cursor < input.length && /[A-Za-z0-9_.]/.test(input[cursor] ?? "")) cursor += 1;
      tokens.push({ t: "word", value: input.slice(index, cursor) });
      index = cursor;
      continue;
    }
    return null;
  }
  return tokens;
}

function ruleSummary(phase: RulePhase, rule: CfRule): string {
  const params = rule.action_parameters ?? {};
  if (phase === "Redirect" || rule.action === "redirect") return redirectSummary(params);
  if (phase === "Configuration" || rule.action === "set_config") return configSummary(params);
  if (phase === "Origin" || rule.action === "route") return originSummary(params);
  if (phase === "Cache" || rule.action === "set_cache_settings") return cacheSummary(params);
  return rule.action ? labelize(rule.action) : "Runs before the Worker";
}

function redirectSummary(params: Record<string, unknown>): string {
  const from = record(params.from_value);
  const target = record(from.target_url);
  const url = text(target.value) || text(params.url) || staticRedirectTarget(text(target.expression));
  const status = from.status_code ?? params.status_code;
  const code = typeof status === "number" ? ` (${status})` : "";
  if (!url) return `Redirects${code}`;
  const host = url.replace(/^https?:\/\//, "").split("/")[0] || url;
  return `Redirects to ${host}${code}`;
}

// Live row label only. The expression is not stored on the map.
function staticRedirectTarget(expression: string): string {
  const found = expression.match(/https?:\/\/[a-z0-9.-]+/gi) ?? [];
  return found.length === 1 ? found[0] : "";
}

function configSummary(params: Record<string, unknown>): string {
  const skips: string[] = [];
  if (params.security_level === "off" || params.security_level === "essentially_off") skips.push("security level");
  if (params.bic === false) skips.push("browser integrity check");
  if (params.disable_apps === true) skips.push("apps");
  if (params.disable_zaraz === true) skips.push("Zaraz");
  if (skips.length > 0) return `Skips ${skips.join(" and ")}`;
  const keys = Object.keys(params);
  if (keys.length === 0) return "Changes request configuration";
  return `Sets ${keys.slice(0, 3).map((key) => labelize(key)).join(", ")}`;
}

function originSummary(params: Record<string, unknown>): string {
  const origin = record(params.origin);
  const host = text(origin.host) || text(params.host_header);
  return host ? `Overrides origin to ${host}` : "Overrides origin";
}

function cacheSummary(params: Record<string, unknown>): string {
  if (params.cache === false) return "Bypasses cache";
  const edge = record(params.edge_ttl);
  const browser = record(params.browser_ttl);
  if (edge.mode === "bypass_by_default" || browser.mode === "bypass") return "Bypasses cache";
  if (params.cache === true) return "Caches matching requests";
  return "Changes cache settings";
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export async function readZeroTrust(token: string, accountId: string, hosts: string[]): Promise<Scan["zeroTrust"]> {
  const empty = { reconnect: false, policiesReconnect: false, routesReconnect: false, apps: [], policies: [], routes: [] };
  try {
    return await readZeroTrustRows(token, accountId, hosts, empty);
  } catch {
    return empty;
  }
}

async function readZeroTrustRows(
  token: string,
  accountId: string,
  hosts: string[],
  empty: Scan["zeroTrust"],
): Promise<Scan["zeroTrust"]> {
  const listed = await cfStatus<{ result?: AccessApp[] }>(token, "GET", `/accounts/${accountId}/access/apps?per_page=50`);
  if (listed.status === 401 || listed.status === 403) {
    return { ...empty, reconnect: true, policiesReconnect: true, ...(await tunnelRoutes(token, accountId, hosts)) };
  }
  const matched = (listed.status === 200 ? listed.body?.result ?? [] : []).filter((app) => appMatches(app, hosts)).slice(0, 20);
  const apps = matched.map((app) => ({
    name: app.name || "Access application",
    domain: app.domain || app.self_hosted_domains?.[0] || "Unavailable",
    type: labelize(app.type || "application"),
  }));
  let policiesReconnect = false;
  const policies: Scan["zeroTrust"]["policies"] = [];
  for (const app of matched) {
    if (!app.id) continue;
    const embedded = app.policies ?? [];
    const rows = embedded.length > 0 ? { status: 200, body: { result: embedded } } : await cfStatus<{ result?: AccessPolicy[] }>(token, "GET", `/accounts/${accountId}/access/apps/${app.id}/policies`);
    if (rows.status === 401 || rows.status === 403) {
      policiesReconnect = true;
      break;
    }
    for (const policy of rows.body?.result ?? []) {
      policies.push({
        app: app.name || app.domain || "Access application",
        name: policy.name || "Policy",
        decision: decisionLabel(policy.decision),
        order: policy.precedence == null ? "Unavailable" : String(policy.precedence),
      });
    }
  }
  return { reconnect: false, policiesReconnect, apps, policies, ...(await tunnelRoutes(token, accountId, hosts)) };
}

async function tunnelRoutes(token: string, accountId: string, hosts: string[]): Promise<{ routesReconnect: boolean; routes: Scan["zeroTrust"]["routes"] }> {
  const listed = await cfStatus<{ result?: { network?: string; tunnel_name?: string; comment?: string }[] }>(token, "GET", `/accounts/${accountId}/teamnet/routes`);
  if (listed.status === 401 || listed.status === 403) return { routesReconnect: true, routes: [] };
  if (listed.status !== 200) return { routesReconnect: false, routes: [] };
  const hostSet = new Set(hosts);
  return {
    routesReconnect: false,
    routes: (listed.body?.result ?? [])
      .filter((route) => route.network && tunnelMatches(route.network, hostSet))
      .map((route) => ({ network: route.network as string, tunnel: route.tunnel_name || route.comment || "Tunnel" })),
  };
}

type AccessPolicy = { name?: string; decision?: string; precedence?: number };
type AccessApp = { id?: string; name?: string; domain?: string; type?: string; self_hosted_domains?: string[]; policies?: AccessPolicy[] };

function appMatches(app: AccessApp, hosts: string[]): boolean {
  const domains = [app.domain, ...(app.self_hosted_domains ?? [])].filter((domain): domain is string => Boolean(domain)).map((domain) => hostOfAddress(domain));
  return domains.some((domain) => hosts.some((host) => host === domain || host.endsWith(`.${domain}`) || domain.endsWith(`.${host}`)));
}

function tunnelMatches(network: string, hosts: Set<string>): boolean {
  const raw = network.split("/")[0]?.toLowerCase() ?? "";
  if (!raw || /^\d+\.\d+/.test(raw) || raw.includes(":")) return false;
  return [...hosts].some((host) => host === raw || host.endsWith(`.${raw}`) || raw.endsWith(`.${host}`));
}

function decisionLabel(decision: string | undefined): string {
  if (decision === "allow") return "Allow";
  if (decision === "deny") return "Block";
  if (decision === "bypass") return "Bypass";
  if (decision === "non_identity") return "Service Auth";
  return decision ? labelize(decision) : "Unavailable";
}

function labelize(value: string): string {
  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => capitalize(part))
    .join(" ");
}
