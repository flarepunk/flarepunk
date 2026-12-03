export const kinds = [
  "d1",
  "kv",
  "r2",
  "queue",
  "object",
  "ai",
  "service",
  "search",
  "messaging",
  "analytics",
  "artifacts",
  "assets",
  "browser",
  "blob",
  "dispatch",
  "hyperdrive",
  "inherit",
  "images",
  "json",
  "media",
  "certificate",
  "variable",
  "pipeline",
  "stream",
  "limit",
  "secret",
  "store",
  "email",
  "vector",
  "version",
  "flag",
  "workflow",
  "wasm",
  "vpc",
  "gateway",
  "generic",
] as const;
export type Kind = (typeof kinds)[number];

export type Health = "ok" | "stale" | "error" | "unknown";

export type ResourceRelation = {
  label: string;
  target: string;
  branch?: string;
};

export type Resource = {
  name: string;
  summary: string;
  kind: Kind;
  detail: string;
  variable?: string;
  shared?: boolean;
  note?: string;
  relation?: ResourceRelation;
  resourceId?: string;
  // Raw Cloudflare binding type and resource name, used to rebuild a wrangler config.
  bindingType?: string;
  resourceName?: string;
};

export type WorkerBinding = {
  variable: string;
  script: string;
  note?: string;
  was?: string;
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

export type Worker = {
  name: string;
  script: string;
  summary: string;
  branch?: string;
  health: Health;
  healthDetail: string;
  variables: number;
  secrets: number;
  vars?: { name: string; value: string }[];
  secretItems?: { name: string }[];
  crons?: string[];
  handlers?: string[] | null;
  settings?: WorkerSettings;
  links: string[];
  bindings: WorkerBinding[];
  resources: Resource[];
};

export type Metric = {
  label: string;
  range: string;
  value: string;
  delta: string;
  bars: number[];
  tone: "info" | "brand" | "muted";
  spike?: number;
  footnote: string;
};

export type Route = {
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

export type ZeroTrust = {
  reconnect: boolean;
  policiesReconnect: boolean;
  routesReconnect: boolean;
  apps: { name: string; domain: string; type: string }[];
  policies: { app: string; name: string; decision: string; order: string }[];
  routes: { network: string; tunnel: string }[];
};

export type ZoneRule = {
  name: string;
  phase: string;
  summary: string;
  scope: string;
  flarepunk: boolean;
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

export type Fact = { label: string; value: string; detail?: string };

export type DefaultZone = {
  zoneId: string;
  zoneName: string;
  paused: boolean;
  https: "On" | "Off" | "Unavailable";
  bots: "On" | "Off" | "Unavailable";
  waf: "On" | "Off" | "Unavailable";
};

const DEFAULT_ZONE_ID = /^[a-f0-9]{32}$/i;

// Keep in step with eligibleDefaultZones in apps/cloud/src/edge-defaults.ts.
export function defaultZones(routes: Route[]): DefaultZone[] {
  const zones = new Map<string, DefaultZone>();
  for (const route of routes) {
    if (route.env.toLowerCase() !== "production") continue;
    if (route.type === "workers.dev" || route.type === "Version URL") continue;
    const host = route.address.split("/")[0]?.trim().toLowerCase().replace(/\.$/, "") ?? "";
    if (!host || host.endsWith(".workers.dev")) continue;
    if (!DEFAULT_ZONE_ID.test(route.zoneId)) continue;
    if (!route.cdn.startsWith("Proxied")) continue;
    const https = onOff(route.https);
    const bots = onOff(route.bots);
    const waf = onOff(route.waf);
    const existing = zones.get(route.zoneId);
    if (!existing) {
      zones.set(route.zoneId, {
        zoneId: route.zoneId,
        zoneName: route.zoneName || "this zone",
        paused: route.zone === "Paused",
        https,
        bots,
        waf,
      });
      continue;
    }
    if (route.zoneName) existing.zoneName = route.zoneName;
    if (route.zone === "Paused") existing.paused = true;
    existing.https = mergeOnOff(existing.https, https);
    existing.bots = mergeOnOff(existing.bots, bots);
    existing.waf = mergeOnOff(existing.waf, waf);
  }
  return [...zones.values()].sort((a, b) => a.zoneName.localeCompare(b.zoneName));
}

function onOff(value: string): "On" | "Off" | "Unavailable" {
  if (value === "On" || value === "Off") return value;
  return "Unavailable";
}

function mergeOnOff(current: "On" | "Off" | "Unavailable", next: "On" | "Off" | "Unavailable"): "On" | "Off" | "Unavailable" {
  if (current === "Unavailable") return next;
  if (next === "Unavailable" || next === current) return current;
  return "Unavailable";
}

export type OverviewModel = {
  name: string;
  description: string;
  partial?: boolean;
  // Primary Worker has no versions yet; only branch previews exist.
  previewOnly?: boolean;
  freeTierEligible: boolean;
  urls: { label: string; href: string; env: string; enabled: boolean }[];
  facts: Fact[];
  source?: string | null;
  metrics: Metric[];
  workers: Worker[];
  routes: Route[];
  zeroTrust?: ZeroTrust | null;
  database: {
    name: string;
    script: string;
    size?: string;
    limit?: string;
    used?: number;
    max?: number;
    facts: { key: string; value: string; detail?: string }[];
  } | null;
};
