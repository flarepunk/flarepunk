import { cloudPost, origin } from "./transport.ts";

export type HostDnsRecord = {
  id?: string;
  name: string;
  type: string | null;
  content: string | null;
  proxied: boolean | null;
  ttl?: number | null;
  priority?: number | null;
};

export type HostDnsType = "A" | "AAAA" | "CNAME" | "TXT" | "MX" | "NS" | "CAA";

export type HostDnsDraft = {
  type: HostDnsType;
  name: string;
  content: string;
  ttl: number;
  proxied?: boolean;
  priority?: number;
};

export type HostRule = {
  phase: string;
  name: string;
  summary: string;
  scope: string;
  decision: string | null;
  id?: string;
  rulesetId?: string;
  zoneId?: string;
  enabled?: boolean;
  expression?: string;
};

export type HostRulePhase =
  | "http_config_settings"
  | "http_request_origin"
  | "http_request_cache_settings"
  | "http_request_dynamic_redirect";

export type HostRuleConfig = {
  key?: string;
  value?: string;
  originHost?: string;
  cacheTtl?: number;
  redirectTo?: string;
};

export type HostAccess = {
  name: string;
  domain: string;
  type: string | null;
  decision: string | null;
};

export type HostHealth = {
  hostname: string;
  kind: "zone" | "workers.dev";
  zone: { id: string; name: string; status: string | null; paused: boolean | null } | null;
  ssl: string | null;
  minTls: string | null;
  https: "On" | "Off" | null;
  bots: "On" | "Off" | null;
  waf: "On" | "Off" | null;
  canonical: "On" | "Off" | null;
  canonicalDetail: string | null;
  dns: HostDnsRecord[] | null;
  certificate: { type: string | null; status: string | null; expiresOn: string | null } | null;
  customCertificate: boolean | null;
  neighbors: HostDnsRecord[] | null;
  rules: HostRule[] | null;
  access: HostAccess[] | null;
  workersDev: { enabled: boolean | null; subdomain: string | null; versionUrls: boolean | null; versionPattern: string | null } | null;
  version: string | null;
};

export type HostMetric = {
  total: number | null;
  bars: number[] | null;
};

export type HostAnalytics = {
  dns: HostMetric;
  http: HostMetric;
};

export type HostEdgeSetting = "https" | "bot_fight" | "canonical" | "waf";

type HostPost = Record<string, unknown> & { action: string; host: string };

function post<T>(cloudOrigin: string, body: HostPost): Promise<T> {
  return cloudPost<T>(cloudOrigin, "/cloud/v1/connect/services/host", body);
}

export async function connectHostHealth(
  cloudOrigin: string,
  body: { host: string; zoneId?: string; script?: string; type?: string; hosts?: string[] },
  signal?: AbortSignal,
): Promise<HostHealth> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/host`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "health", ...body }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as HostHealth & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}

export async function connectHostAnalytics(
  cloudOrigin: string,
  host: string,
  zoneId: string,
  signal?: AbortSignal,
): Promise<HostAnalytics> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/host`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "analytics", host, zoneId }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as HostAnalytics & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return {
    dns: data.dns ?? { total: null, bars: null },
    http: data.http ?? { total: null, bars: null },
  };
}

export function connectHostSsl(cloudOrigin: string, host: string, zoneId: string, value: "off" | "flexible" | "full" | "strict"): Promise<{ ssl?: string | null }> {
  return post(cloudOrigin, { action: "ssl", host, zoneId, value });
}

export function connectHostMinTls(cloudOrigin: string, host: string, zoneId: string, value: "1.0" | "1.1" | "1.2" | "1.3"): Promise<{ minTls?: string | null }> {
  return post(cloudOrigin, { action: "min_tls", host, zoneId, value });
}

export function connectHostEdge(
  cloudOrigin: string,
  host: string,
  zoneId: string,
  setting: HostEdgeSetting,
  value: "on" | "off",
): Promise<{ ok: true } & Record<string, unknown>> {
  return post(cloudOrigin, { action: "edge", host, zoneId, setting, value });
}

export function connectHostSubdomain(
  cloudOrigin: string,
  host: string,
  script: string,
  action: "workers_dev" | "version_urls",
  value: boolean,
): Promise<{ enabled: boolean | null; versionUrls: boolean | null }> {
  return post(cloudOrigin, { action, host, script, value });
}

export async function connectHostDnsList(
  cloudOrigin: string,
  host: string,
  zoneId: string,
  signal?: AbortSignal,
): Promise<{ records: HostDnsRecord[] | null }> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/host`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "dns_list", host, zoneId }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as { records?: HostDnsRecord[] | null; error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return { records: data.records ?? null };
}

export function connectHostDnsCreate(
  cloudOrigin: string,
  host: string,
  zoneId: string,
  draft: HostDnsDraft,
): Promise<{ record: HostDnsRecord }> {
  return post(cloudOrigin, { action: "dns_create", host, zoneId, ...draft });
}

export function connectHostDnsUpdate(
  cloudOrigin: string,
  host: string,
  zoneId: string,
  id: string,
  draft: HostDnsDraft,
): Promise<{ record: HostDnsRecord }> {
  return post(cloudOrigin, { action: "dns_update", host, zoneId, id, ...draft });
}

export function connectHostDnsDelete(
  cloudOrigin: string,
  host: string,
  zoneId: string,
  id: string,
): Promise<{ ok: true; deleted: string }> {
  return post(cloudOrigin, { action: "dns_delete", host, zoneId, id });
}

type HostRuleTarget = { host: string; zoneId: string; script: string; hosts: string[] };

export function connectHostRuleCreate(
  cloudOrigin: string,
  body: HostRuleTarget & { phase: HostRulePhase; name: string; path?: string; config?: HostRuleConfig },
): Promise<{ ok: true; rule: HostRule }> {
  return post(cloudOrigin, { action: "rule_create", ...body });
}

export function connectHostRuleUpdate(
  cloudOrigin: string,
  body: HostRuleTarget & {
    id: string;
    rulesetId: string;
    name?: string;
    path?: string;
    expression?: string;
    enabled?: boolean;
    config?: HostRuleConfig;
  },
): Promise<{ ok: true; rule: HostRule }> {
  return post(cloudOrigin, { action: "rule_update", ...body });
}

export function connectHostRuleEnable(
  cloudOrigin: string,
  body: HostRuleTarget & { id: string; rulesetId: string; enabled: boolean },
): Promise<{ ok: true; rule: HostRule }> {
  return post(cloudOrigin, { action: "rule_enable", ...body });
}

export function connectHostRuleDelete(
  cloudOrigin: string,
  body: HostRuleTarget & { id: string; rulesetId: string },
): Promise<{ ok: true; deleted: string }> {
  return post(cloudOrigin, { action: "rule_delete", ...body });
}
