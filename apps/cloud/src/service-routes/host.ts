import { accountCall } from "../cf-account.ts";
import { cfStatus } from "../cf.ts";
import { isFlarepunkRule, managedWafLabel, writeEdgeDefault } from "../edge-defaults.ts";
import type { Env } from "../env.ts";
import { expressionLockedToHosts } from "../scan.ts";
import { dataError, loadConnectionDocument, openGrant } from "./helpers.ts";

const API = "https://api.cloudflare.com./client/v4";
const ZONE_ID = /^[a-f0-9]{32}$/i;
const RULESET_ID = /^[a-f0-9]{32}$/i;
const SCRIPT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const SSL_VALUES = ["off", "flexible", "full", "strict"] as const;
const TLS_VALUES = ["1.0", "1.1", "1.2", "1.3"] as const;
const EDGE_SETTINGS = ["https", "bot_fight", "canonical", "waf"] as const;
// Writable phases only. http_request_firewall_managed is the Zone WAF switch and custom WAF stays out.
const RULE_PHASES = [
  ["http_config_settings", "Config rule"],
  ["http_request_origin", "Origin rule"],
  ["http_request_cache_settings", "Cache rule"],
  ["http_request_dynamic_redirect", "Redirect"],
] as const;
const PHASE_LABELS: Map<string, string> = new Map(RULE_PHASES.map(([phase, label]) => [phase, label]));
// set_config keys this editor may write. Anything else is refused rather than guessed.
const CONFIG_KEYS = [
  "ssl",
  "always_use_https",
  "automatic_https_rewrites",
  "bic",
  "mirage",
  "security_level",
  "email_obfuscation",
  "opportunistic_encryption",
] as const;
const MAX_PROJECT_HOSTS = 10;
const MAX_RULESET_TTL = 31_536_000;
// set_config keys that take a boolean. Every other allowed key keeps the string the user typed.
const CONFIG_BOOLEAN_KEYS = [
  "always_use_https",
  "automatic_https_rewrites",
  "bic",
  "mirage",
  "email_obfuscation",
  "opportunistic_encryption",
] as const;

export type SslMode = (typeof SSL_VALUES)[number];
export type TlsVersion = (typeof TLS_VALUES)[number];
export type EdgeSetting = (typeof EDGE_SETTINGS)[number];
export type OnOff = "On" | "Off";

export const DNS_TYPES = ["A", "AAAA", "CNAME", "TXT", "MX", "NS", "CAA"] as const;
export type DnsType = (typeof DNS_TYPES)[number];
const PROXY_TYPES = new Set<DnsType>(["A", "AAAA", "CNAME"]);
const MAX_DNS_CONTENT = 4096;
const MAX_DNS_TTL = 86_400;

export type HostDnsRecord = {
  id?: string;
  name: string;
  type: string | null;
  content: string | null;
  proxied: boolean | null;
  ttl?: number | null;
  priority?: number | null;
};

export type HostRule = {
  phase: string;
  name: string;
  summary: string;
  scope: string;
  decision: string | null;
  // Write identity. Absent when Cloudflare did not report the rule's ids.
  id?: string;
  rulesetId?: string;
  zoneId?: string;
  enabled?: boolean;
  expression?: string;
};

export type RuleConfig = {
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

export type HostMetric = {
  total: number | null;
  bars: number[] | null;
};

export type HostAnalytics = {
  dns: HostMetric;
  http: HostMetric;
};

export type HostHealth = {
  hostname: string;
  kind: "zone" | "workers.dev";
  zone: { id: string; name: string; status: string | null; paused: boolean | null } | null;
  ssl: string | null;
  minTls: string | null;
  https: OnOff | null;
  bots: OnOff | null;
  waf: OnOff | null;
  canonical: OnOff | null;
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

type Envelope<T> = { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] };

export function hostOfAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const host = value.split("/")[0]?.trim().toLowerCase().replace(/\.$/, "") ?? "";
  if (!host || host.includes("/") || host.includes("?") || host.length > 253) return null;
  const bare = host.startsWith("*-") ? host.slice(2) : host;
  if (!HOST.test(bare)) return null;
  return host;
}

export function zoneId(value: unknown): string | null {
  if (typeof value !== "string" || !ZONE_ID.test(value) || value.includes("/") || value.includes("?")) return null;
  return value;
}

export function dnsRecordId(value: unknown): string | null {
  return zoneId(value);
}

export function dnsType(value: unknown): DnsType | null {
  if (typeof value !== "string") return null;
  const type = value.trim().toUpperCase();
  return (DNS_TYPES as readonly string[]).includes(type) ? (type as DnsType) : null;
}

export function dnsName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase().replace(/\.+$/, "");
  if (!name || name.includes("/") || name.includes("?") || name.length > 253) return null;
  if (name === "@") return "@";
  if (HOST.test(name)) return name;
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(name)) return name;
  return null;
}

export function dnsContent(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const content = value.trim();
  if (!content || content.length > MAX_DNS_CONTENT) return null;
  return content;
}

export function dnsTtl(value: unknown): number | null {
  const ttl = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(ttl) || ttl < 1 || ttl > MAX_DNS_TTL) return null;
  const rounded = Math.round(ttl);
  if (rounded === 1 || rounded >= 60) return rounded;
  return null;
}

export function dnsPriority(value: unknown): number | null {
  const priority = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isInteger(priority) || priority < 0 || priority > 65535) return null;
  return priority;
}

export function dnsProxied(type: DnsType, value: unknown): boolean {
  if (!PROXY_TYPES.has(type)) return false;
  return value === true || value === "on";
}

export function rulesetId(value: unknown): string | null {
  if (typeof value !== "string" || !RULESET_ID.test(value) || value.includes("/") || value.includes("?")) return null;
  return value;
}

export function rulePhase(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = RULE_PHASES.find(([phase]) => phase === value);
  return match ? match[0] : null;
}

// The hostnames this Worker answers on: routes pointed at it, with any /* pattern stripped.
export function projectHosts(addresses: string[]): string[] {
  const hosts = new Set<string>();
  for (const address of addresses) {
    const host = hostOfAddress(address);
    if (host) hosts.add(host);
  }
  return [...hosts].sort();
}

// `(http.host eq "a" or http.host eq "b")`. Empty when there is no host to lock to.
export function hostLock(hosts: string[]): string {
  const list = projectHosts(hosts);
  if (list.length === 0) return "";
  return `(${list.map((host) => `http.host eq "${host}"`).join(" or ")})`;
}

// Always keeps a host lock. An existing host-only group is replaced, so edits never nest locks or drop one.
export function withHostLock(expression: string, hosts: string[]): string {
  const lock = hostLock(hosts);
  if (!lock) return "";
  const body = stripHostFilter(expression.trim());
  return body ? `${lock} and ${body}` : lock;
}

// A rule is project-owned only when every request it can match is on a project host.
export function ruleOwnedByProject(expression: string, hosts: string[]): boolean {
  const project = projectHosts(hosts);
  if (project.length === 0) return false;
  return expressionLockedToHosts(expression, project);
}

export function scriptName(value: unknown): string | null {
  if (typeof value !== "string" || !SCRIPT.test(value) || value.includes("/") || value.includes("?")) return null;
  return value;
}

export function sslMode(value: unknown): SslMode | null {
  return typeof value === "string" && (SSL_VALUES as readonly string[]).includes(value) ? (value as SslMode) : null;
}

export function tlsVersion(value: unknown): TlsVersion | null {
  return typeof value === "string" && (TLS_VALUES as readonly string[]).includes(value) ? (value as TlsVersion) : null;
}

export function edgeSetting(value: unknown): EdgeSetting | null {
  return typeof value === "string" && (EDGE_SETTINGS as readonly string[]).includes(value) ? (value as EdgeSetting) : null;
}

export function hostSurface(host: string, type?: string): "zone" | "workers.dev" {
  if (type === "workers.dev" || type === "Version URL") return "workers.dev";
  return host.endsWith(".workers.dev") ? "workers.dev" : "zone";
}

export function sslLabel(value: string | undefined): string | null {
  if (value === "strict") return "Full (strict)";
  if (value === "full") return "Full";
  if (value === "flexible") return "Flexible";
  if (value === "off") return "Off";
  if (!value) return null;
  return value;
}

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : "";
  const host = hostOfAddress(body.host);
  if (!action || !host) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  const accountId = open.row.account_id;
  const script = scriptName(body.script) ?? scriptName(open.row.script_name);
  const id = zoneId(body.zoneId);
  try {
    if (action === "health") {
      const type = typeof body.type === "string" ? body.type : "";
      const hosts = projectHosts(Array.isArray(body.hosts) ? body.hosts.filter((item): item is string => typeof item === "string") : []);
      return Response.json(await readHealth(open.token, accountId, host, id, script, hostSurface(host, type), hosts));
    }
    if (action === "analytics") {
      if (!id) return Response.json({ error: "invalid_input" }, { status: 400 });
      return Response.json(await readAnalytics(open.token, id));
    }
    if (action === "ssl") {
      const mode = sslMode(body.value);
      if (!id || !mode) return Response.json({ error: "invalid_input" }, { status: 400 });
      return Response.json(await writeSetting(open.token, id, "ssl", mode));
    }
    if (action === "min_tls") {
      const version = tlsVersion(body.value);
      if (!id || !version) return Response.json({ error: "invalid_input" }, { status: 400 });
      return Response.json(await writeSetting(open.token, id, "min_tls_version", version));
    }
    if (action === "edge") {
      const setting = edgeSetting(body.setting);
      const value = body.value === "on" || body.value === "off" ? body.value : null;
      if (!id || !setting || !value) return Response.json({ error: "invalid_input" }, { status: 400 });
      if (!open.row.script_name) return Response.json({ error: "worker_not_selected" }, { status: 409 });
      const document = await loadConnectionDocument(env, open.token, open.row, accountId, open.row.script_name);
      const result = await writeEdgeDefault(open.token, document, { zoneId: id, setting, value });
      if (!result.ok) return Response.json({ error: result.error }, { status: result.error === "reconnect" ? 403 : result.error === "invalid_input" ? 400 : 409 });
      return Response.json(result);
    }
    if (action === "workers_dev" || action === "version_urls") {
      const enabled = body.value === true || body.value === "on";
      const disabled = body.value === false || body.value === "off";
      if (!script || (!enabled && !disabled)) return Response.json({ error: "invalid_input" }, { status: 400 });
      return Response.json(await writeSubdomain(open.token, accountId, script, action === "workers_dev" ? "enabled" : "previews_enabled", enabled));
    }
    if (action === "dns_list" || action === "dns_create" || action === "dns_update" || action === "dns_delete") {
      if (!id) return Response.json({ error: "invalid_input" }, { status: 400 });
      if (action === "dns_list") return Response.json({ records: await listDns(open.token, id) });
      if (action === "dns_delete") {
        const record = dnsRecordId(body.id);
        if (!record) return Response.json({ error: "invalid_input" }, { status: 400 });
        return Response.json(await deleteDns(open.token, id, record));
      }
      const draft = dnsDraft(body);
      if (!draft) return Response.json({ error: "invalid_input" }, { status: 400 });
      if (action === "dns_create") return Response.json({ record: await createDns(open.token, id, draft) });
      const record = dnsRecordId(body.id);
      if (!record) return Response.json({ error: "invalid_input" }, { status: 400 });
      return Response.json({ record: await updateDns(open.token, id, record, draft) });
    }
    if (action === "rule_create" || action === "rule_update" || action === "rule_delete" || action === "rule_enable") {
      const hosts = projectHosts(Array.isArray(body.hosts) ? body.hosts.filter((item): item is string => typeof item === "string") : []);
      if (!id || hosts.length === 0 || !hosts.includes(host)) return Response.json({ error: "invalid_input" }, { status: 400 });
      if (action === "rule_create") {
        const phase = rulePhase(body.phase);
        if (!phase) return Response.json({ error: "invalid_input" }, { status: 400 });
        return Response.json(await createRule(open.token, { zoneId: id, phase, host, hosts, name: body.name, path: body.path, config: body.config }));
      }
      const ruleset = rulesetId(body.rulesetId);
      const ruleId = rulesetId(body.id);
      if (!ruleset || !ruleId) return Response.json({ error: "invalid_input" }, { status: 400 });
      const target = { zoneId: id, rulesetId: ruleset, ruleId, host, hosts };
      if (action === "rule_delete") return Response.json(await deleteRule(open.token, target));
      if (action === "rule_enable") {
        if (typeof body.enabled !== "boolean") return Response.json({ error: "invalid_input" }, { status: 400 });
        return Response.json(await enableRule(open.token, target, body.enabled));
      }
      return Response.json(
        await updateRule(open.token, target, {
          name: body.name,
          path: body.path,
          expression: body.expression,
          enabled: body.enabled,
          config: body.config,
        }),
      );
    }
    return Response.json({ error: "invalid_input" }, { status: 400 });
  } catch (error) {
    const denied = error instanceof Error && error.message === "host_write_unauthorized" ? "host_write_unauthorized" : "host_unauthorized";
    return dataError(error, denied);
  }
}

async function readHealth(
  token: string,
  accountId: string,
  host: string,
  id: string | null,
  script: string | null,
  kind: "zone" | "workers.dev",
  project: string[],
): Promise<HostHealth> {
  const blank: HostHealth = {
    hostname: host,
    kind,
    zone: null,
    ssl: null,
    minTls: null,
    https: null,
    bots: null,
    waf: null,
    canonical: null,
    canonicalDetail: null,
    dns: null,
    certificate: null,
    customCertificate: null,
    neighbors: null,
    rules: null,
    access: null,
    workersDev: null,
    version: null,
  };
  const [version, workersDev, access] = await Promise.all([
    script ? readVersion(token, accountId, script) : Promise.resolve(null),
    kind === "workers.dev" && script ? readWorkersDev(token, accountId, script) : Promise.resolve(null),
    readAccess(token, accountId, host),
  ]);
  blank.version = version;
  blank.workersDev = workersDev;
  blank.access = access;
  if (kind === "workers.dev" || !id) return blank;
  const [zone, settings, dns, packs, custom, bots, waf, canonical, rules, neighbors] = await Promise.all([
    readZone(token, id),
    readSettings(token, id),
    readDns(token, id, projectHosts([host, ...project]).slice(0, MAX_PROJECT_HOSTS)),
    readCertificate(token, id, host),
    readCustomCert(token, id),
    readBots(token, id),
    readWaf(token, id),
    readCanonical(token, id, host),
    readRules(token, id, host),
    readNeighbors(token, id),
  ]);
  return {
    ...blank,
    zone,
    ssl: settings.ssl,
    minTls: settings.minTls,
    https: settings.https,
    bots,
    waf,
    canonical: canonical.state,
    canonicalDetail: canonical.detail,
    dns,
    certificate: packs,
    customCertificate: custom,
    neighbors,
    rules,
  };
}

async function readZone(token: string, id: string): Promise<HostHealth["zone"]> {
  const response = await cfStatus<{ result?: { id?: string; name?: string; status?: string; paused?: boolean } }>(token, "GET", `/zones/${id}`);
  if (response.status === 401 || response.status === 403) throw new Error("host_unauthorized");
  const row = response.status === 200 ? response.body?.result : null;
  if (!row?.id || !row.name) return null;
  return {
    id: row.id,
    name: row.name,
    status: row.paused ? "Paused" : row.status ? capitalize(row.status) : null,
    paused: typeof row.paused === "boolean" ? row.paused : null,
  };
}

async function readSettings(token: string, id: string): Promise<{ ssl: string | null; minTls: string | null; https: OnOff | null }> {
  const response = await cfStatus<{ result?: { id?: string; value?: unknown }[] }>(token, "GET", `/zones/${id}/settings`);
  if (response.status === 401 || response.status === 403) throw new Error("host_unauthorized");
  if (response.status !== 200 || !response.body?.result) return { ssl: null, minTls: null, https: null };
  const row: Record<string, string> = {};
  for (const item of response.body.result) {
    if (item.id && item.value != null) row[item.id] = String(item.value);
  }
  return {
    ssl: sslLabel(row.ssl),
    minTls: row.min_tls_version || null,
    https: onOff(row.always_use_https),
  };
}

// Records for this project's hosts only. Extra zone names stay in blast radius (readNeighbors).
async function readDns(token: string, id: string, hosts: string[]): Promise<HostDnsRecord[] | null> {
  if (hosts.length === 0) return null;
  const responses = await Promise.all(
    hosts.map((name) =>
      cfStatus<{ result?: { name?: string; type?: string; content?: string; proxied?: boolean }[] }>(
        token,
        "GET",
        `/zones/${id}/dns_records?${new URLSearchParams({ name, per_page: "100" }).toString()}`,
      ),
    ),
  );
  if (responses.some((response) => response.status === 401 || response.status === 403)) return null;
  if (responses.some((response) => response.status !== 200)) return null;
  const seen = new Set<string>();
  const rows: HostDnsRecord[] = [];
  for (const response of responses) {
    for (const row of response.body?.result ?? []) {
      if (!row.name) continue;
      const name = String(row.name).toLowerCase().replace(/\.$/, "");
      const key = `${name}|${row.type ?? ""}|${row.content ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ name, type: row.type ?? null, content: row.content ?? null, proxied: typeof row.proxied === "boolean" ? row.proxied : null });
    }
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

async function readNeighbors(token: string, id: string): Promise<HostDnsRecord[] | null> {
  const response = await cfStatus<{ result?: { name?: string; type?: string; content?: string; proxied?: boolean }[] }>(
    token,
    "GET",
    `/zones/${id}/dns_records?per_page=100`,
  );
  if (response.status !== 200) return null;
  const seen = new Set<string>();
  const rows: HostDnsRecord[] = [];
  for (const row of response.body?.result ?? []) {
    const name = row.name?.toLowerCase().replace(/\.$/, "") ?? "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    rows.push({
      name,
      type: row.type ?? null,
      content: row.content ?? null,
      proxied: typeof row.proxied === "boolean" ? row.proxied : null,
    });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

async function readCertificate(
  token: string,
  id: string,
  host: string,
): Promise<{ type: string | null; status: string | null; expiresOn: string | null } | null> {
  const response = await cfStatus<{
    result?: { type?: string; status?: string; hosts?: string[]; certificates?: { expires_on?: string }[] }[];
  }>(token, "GET", `/zones/${id}/ssl/certificate_packs`);
  if (response.status !== 200 || !response.body?.result) return null;
  const packs = response.body.result;
  const match =
    packs.find((pack) => (pack.hosts ?? []).some((item) => item.toLowerCase() === host || host.endsWith(`.${item.toLowerCase()}`))) ?? packs[0];
  if (!match) return null;
  const expires = match.certificates?.map((item) => item.expires_on).find((item) => item) ?? null;
  return {
    type: certType(match.type),
    status: match.status ? capitalize(match.status) : null,
    expiresOn: expires,
  };
}

async function readCustomCert(token: string, id: string): Promise<boolean | null> {
  const response = await cfStatus<{ result?: unknown[] }>(token, "GET", `/zones/${id}/custom_certificates`);
  if (response.status !== 200) return null;
  return (response.body?.result ?? []).length > 0;
}

async function readBots(token: string, id: string): Promise<OnOff | null> {
  const response = await cfStatus<{ result?: { fight_mode?: boolean } }>(token, "GET", `/zones/${id}/bot_management`);
  if (response.status !== 200 || !response.body?.result) return null;
  if (response.body.result.fight_mode === true) return "On";
  if (response.body.result.fight_mode === false) return "Off";
  return null;
}

async function readWaf(token: string, id: string): Promise<OnOff | null> {
  const response = await cfStatus<{ result?: { rules?: { action?: string; enabled?: boolean }[] } }>(
    token,
    "GET",
    `/zones/${id}/rulesets/phases/http_request_firewall_managed/entrypoint`,
  );
  const label = managedWafLabel(response.status, response.body);
  return label === "On" || label === "Off" ? label : null;
}

async function readCanonical(token: string, id: string, host: string): Promise<{ state: OnOff | null; detail: string | null }> {
  const response = await cfStatus<{ result?: { rules?: { ref?: string; description?: string; enabled?: boolean; expression?: string }[] } }>(
    token,
    "GET",
    `/zones/${id}/rulesets/phases/http_request_dynamic_redirect/entrypoint`,
  );
  if (response.status === 404) return { state: "Off", detail: null };
  if (response.status !== 200) return { state: null, detail: null };
  const rule = (response.body?.result?.rules ?? []).find((item) => isFlarepunkRule(item) && item.enabled !== false);
  if (!rule) return { state: "Off", detail: null };
  const source = rule.expression?.match(/http\.host eq "([a-z0-9.-]+)"/i)?.[1] ?? host;
  return { state: "On", detail: `Redirects ${source}` };
}

async function readRules(token: string, id: string, host: string): Promise<HostRule[] | null> {
  const rows: HostRule[] = [];
  let denied = false;
  await Promise.all(
    RULE_PHASES.map(async ([phase, label]) => {
      const response = await cfStatus<{ result?: { id?: string; rules?: CfRule[] } }>(token, "GET", `/zones/${id}/rulesets/phases/${phase}/entrypoint`);
      if (response.status === 401 || response.status === 403) {
        denied = true;
        return;
      }
      if (response.status === 404 || response.status !== 200) return;
      const rulesetId = response.body?.result?.id ?? "";
      for (const [index, rule] of (response.body?.result?.rules ?? []).entries()) {
        // The Flarepunk canonical redirect is the Zone toggle, never a Rules row.
        if (isFlarepunkRule(rule)) continue;
        const expression = rule.expression ?? "";
        if (expression && !expressionMatches(expression, host)) continue;
        rows.push({
          phase: label,
          name: rule.description?.trim() || `${label} ${index + 1}`,
          summary: ruleSummary(rule),
          scope: scopeOf(expression, host),
          decision: decisionOf(rule),
          id: rule.id,
          rulesetId: rulesetId || undefined,
          zoneId: id,
          enabled: rule.enabled !== false,
          expression: rule.expression,
        });
      }
    }),
  );
  if (denied && rows.length === 0) return null;
  return rows;
}

async function readAccess(token: string, accountId: string, host: string): Promise<HostAccess[] | null> {
  const response = await cfStatus<{ result?: { name?: string; domain?: string; type?: string }[] }>(
    token,
    "GET",
    `/accounts/${accountId}/access/apps?per_page=50`,
  );
  if (response.status === 401 || response.status === 403) return null;
  if (response.status !== 200) return null;
  return (response.body?.result ?? [])
    .filter((app) => {
      const domain = app.domain?.toLowerCase() ?? "";
      return domain === host || domain.startsWith(`${host}/`) || domain.endsWith(`.${host}`) || domain.includes(`${host}/`);
    })
    .map((app) => ({
      name: app.name?.trim() || app.domain || "Access app",
      domain: app.domain ?? host,
      type: app.type ?? null,
      decision: null,
    }));
}

async function readWorkersDev(
  token: string,
  accountId: string,
  script: string,
): Promise<HostHealth["workersDev"]> {
  const [subdomain, account] = await Promise.all([
    cfStatus<{ result?: { enabled?: boolean; previews_enabled?: boolean } }>(
      token,
      "GET",
      `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/subdomain`,
    ),
    cfStatus<{ result?: { subdomain?: string } }>(token, "GET", `/accounts/${accountId}/workers/subdomain`),
  ]);
  if (subdomain.status === 401 || subdomain.status === 403) throw new Error("host_unauthorized");
  if (subdomain.status !== 200 && account.status !== 200) return { enabled: null, subdomain: null, versionUrls: null, versionPattern: null };
  const enabled = subdomain.body?.result?.enabled;
  const previews = subdomain.body?.result?.previews_enabled;
  const name = account.body?.result?.subdomain?.trim() || null;
  return {
    enabled: typeof enabled === "boolean" ? enabled : null,
    subdomain: name,
    versionUrls: typeof previews === "boolean" ? previews : null,
    versionPattern: previews && name ? `<ver>-${script}.${name}.workers.dev` : null,
  };
}

async function readVersion(token: string, accountId: string, script: string): Promise<string | null> {
  const response = await cfStatus<{ result?: { deployments?: { versions?: { version_id?: string }[] }[] } | { versions?: { version_id?: string }[] } }>(
    token,
    "GET",
    `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/deployments?per_page=1`,
  );
  if (response.status !== 200) return null;
  const result = response.body?.result;
  const first = Array.isArray((result as { deployments?: unknown })?.deployments)
    ? (result as { deployments: { versions?: { version_id?: string }[] }[] }).deployments[0]
    : (result as { versions?: { version_id?: string }[] } | undefined);
  const id = first?.versions?.[0]?.version_id?.trim() ?? "";
  return id ? id.slice(0, 8) : null;
}

const ANALYTICS_HOURS = 24;

type GqlMetricRow = { count?: number; sum?: { queries?: number; requests?: number }; dimensions?: { datetimeHour?: string; datetime?: string } };
type GqlZoneBody = {
  errors?: unknown[];
  data?: { viewer?: { zones?: { series?: GqlMetricRow[] }[] } };
};

async function readAnalytics(token: string, id: string): Promise<HostAnalytics> {
  const end = new Date();
  const start = new Date(end.getTime() - ANALYTICS_HOURS * 3600 * 1000);
  const variables = { zone: id, start: start.toISOString(), end: end.toISOString() };
  const [dns, http] = await Promise.all([
    zoneMetric(
      token,
      `query ZoneDns($zone: string!, $start: Time!, $end: Time!) {
        viewer { zones(filter: { zoneTag: $zone }) {
          series: dnsAnalyticsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start, datetime_leq: $end }) {
            count
            dimensions { datetimeHour }
          }
        } }
      }`,
      variables,
    ),
    zoneMetric(
      token,
      `query ZoneHttp($zone: string!, $start: Time!, $end: Time!) {
        viewer { zones(filter: { zoneTag: $zone }) {
          series: httpRequestsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start, datetime_leq: $end }) {
            count
            dimensions { datetimeHour }
          }
        } }
      }`,
      variables,
    ),
  ]);
  return { dns, http };
}

async function zoneMetric(token: string, query: string, variables: { zone: string; start: string; end: string }): Promise<HostMetric> {
  const response = await cfStatus<GqlZoneBody>(token, "POST", "/graphql", JSON.stringify({ query, variables }));
  if (response.status === 401 || response.status === 403) throw new Error("host_unauthorized");
  const rows = response.body?.data?.viewer?.zones?.[0]?.series;
  if (response.status !== 200 || response.body?.errors || !Array.isArray(rows)) return { total: null, bars: null };
  const bars = Array(ANALYTICS_HOURS).fill(0) as number[];
  const endHour = Date.UTC(
    new Date(variables.end).getUTCFullYear(),
    new Date(variables.end).getUTCMonth(),
    new Date(variables.end).getUTCDate(),
    new Date(variables.end).getUTCHours(),
  );
  let total = 0;
  for (const row of rows) {
    const value = typeof row.count === "number" && Number.isFinite(row.count) ? row.count : 0;
    total += value;
    const stamp = row.dimensions?.datetimeHour || row.dimensions?.datetime;
    if (!stamp) continue;
    const ms = Date.parse(stamp);
    if (Number.isNaN(ms)) continue;
    const hour = new Date(ms);
    const index = ANALYTICS_HOURS - 1 - Math.floor((endHour - Date.UTC(hour.getUTCFullYear(), hour.getUTCMonth(), hour.getUTCDate(), hour.getUTCHours())) / 3600000);
    if (index < 0 || index >= ANALYTICS_HOURS) continue;
    bars[index] += value;
  }
  return { total, bars };
}

type DnsDraft = { type: DnsType; name: string; content: string; ttl: number; proxied: boolean; priority?: number };

type CfDnsRow = {
  id?: string;
  name?: string;
  type?: string;
  content?: string;
  proxied?: boolean;
  ttl?: number;
  priority?: number;
  data?: { flags?: number; tag?: string; value?: string };
};

export function dnsDraft(body: Record<string, unknown>): DnsDraft | null {
  const type = dnsType(body.type);
  const name = dnsName(body.name);
  const content = dnsContent(body.content);
  const ttl = dnsTtl(body.ttl ?? 1);
  if (!type || !name || !content || ttl == null) return null;
  const proxied = dnsProxied(type, body.proxied);
  const draft: DnsDraft = { type, name, content, ttl: proxied ? 1 : ttl, proxied };
  if (type === "MX") {
    const priority = dnsPriority(body.priority);
    if (priority == null) return null;
    draft.priority = priority;
  }
  return draft;
}

function mapDnsRow(row: CfDnsRow): HostDnsRecord | null {
  const name = row.name?.toLowerCase().replace(/\.+$/, "") ?? "";
  if (!name) return null;
  const content = row.content?.trim() || caaContent(row.data);
  return {
    id: dnsRecordId(row.id) ?? undefined,
    name,
    type: row.type ?? null,
    content,
    proxied: typeof row.proxied === "boolean" ? row.proxied : null,
    ttl: typeof row.ttl === "number" ? row.ttl : null,
    priority: typeof row.priority === "number" ? row.priority : null,
  };
}

function caaContent(data: CfDnsRow["data"]): string | null {
  if (!data || typeof data.tag !== "string" || !data.tag) return null;
  const flags = typeof data.flags === "number" ? data.flags : 0;
  const value = typeof data.value === "string" ? data.value : "";
  return `${flags} ${data.tag} ${value}`.trim();
}

async function listDns(token: string, id: string): Promise<HostDnsRecord[] | null> {
  const response = await cfStatus<{ result?: CfDnsRow[] }>(token, "GET", `/zones/${id}/dns_records?per_page=100`);
  if (response.status === 401 || response.status === 403) throw new Error("host_unauthorized");
  if (response.status !== 200) return null;
  const rows: HostDnsRecord[] = [];
  for (const row of response.body?.result ?? []) {
    const mapped = mapDnsRow(row);
    if (mapped) rows.push(mapped);
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name) || (a.type ?? "").localeCompare(b.type ?? ""));
}

async function createDns(token: string, id: string, draft: DnsDraft): Promise<HostDnsRecord> {
  const response = await zoneCall<CfDnsRow>(token, "POST", `/zones/${id}/dns_records`, JSON.stringify(dnsBody(draft)));
  if (response.status === 401 || response.status === 403) throw new Error("host_write_unauthorized");
  if (response.status === 400) throw new Error("invalid_input");
  if ((response.status !== 200 && response.status !== 201) || response.body?.success === false) throw new Error("cloudflare_request_failed");
  const mapped = mapDnsRow(response.body?.result ?? {});
  if (!mapped) throw new Error("cloudflare_request_failed");
  return mapped;
}

async function updateDns(token: string, id: string, record: string, draft: DnsDraft): Promise<HostDnsRecord> {
  const response = await zoneCall<CfDnsRow>(token, "PATCH", `/zones/${id}/dns_records/${record}`, JSON.stringify(dnsBody(draft)));
  if (response.status === 401 || response.status === 403) throw new Error("host_write_unauthorized");
  if (response.status === 400) throw new Error("invalid_input");
  if (response.status === 404) throw new Error("not_found");
  if (response.status !== 200 || response.body?.success === false) throw new Error("cloudflare_request_failed");
  const mapped = mapDnsRow(response.body?.result ?? {});
  if (!mapped) throw new Error("cloudflare_request_failed");
  return mapped;
}

async function deleteDns(token: string, id: string, record: string): Promise<{ ok: true; deleted: string }> {
  const response = await zoneCall<{ id?: string }>(token, "DELETE", `/zones/${id}/dns_records/${record}`);
  if (response.status === 401 || response.status === 403) throw new Error("host_write_unauthorized");
  if (response.status === 404) throw new Error("not_found");
  if (response.status !== 200 || response.body?.success === false) throw new Error("cloudflare_request_failed");
  return { ok: true, deleted: record };
}

function dnsBody(draft: DnsDraft): Record<string, unknown> {
  const body: Record<string, unknown> = {
    type: draft.type,
    name: draft.name,
    content: draft.content,
    ttl: draft.ttl,
    proxied: draft.proxied,
  };
  if (draft.priority != null) body.priority = draft.priority;
  return body;
}

async function writeSetting(token: string, id: string, setting: "ssl" | "min_tls_version", value: string): Promise<{ ssl?: string | null; minTls?: string | null }> {
  const path = `/zones/${id}/settings/${setting}`;
  const response = await zoneCall<{ value?: string }>(token, "PATCH", path, JSON.stringify({ value }));
  if (response.status === 401 || response.status === 403) throw new Error("host_write_unauthorized");
  if (response.status !== 200 || response.body?.success === false) throw new Error("cloudflare_request_failed");
  const written = response.body?.result?.value ?? value;
  if (setting === "ssl") return { ssl: sslLabel(written) };
  return { minTls: written };
}

async function writeSubdomain(
  token: string,
  accountId: string,
  script: string,
  field: "enabled" | "previews_enabled",
  value: boolean,
): Promise<{ enabled: boolean | null; versionUrls: boolean | null }> {
  const path = `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/subdomain`;
  const current = await accountCall(token, "GET", path);
  if (current.status === 401 || current.status === 403) throw new Error("host_write_unauthorized");
  if (current.status !== 200) throw new Error("cloudflare_request_failed");
  const body = (await current.json().catch(() => null)) as { result?: { enabled?: boolean; previews_enabled?: boolean } } | null;
  const enabled = field === "enabled" ? value : body?.result?.enabled;
  const previews = field === "previews_enabled" ? value : body?.result?.previews_enabled;
  if (typeof enabled !== "boolean") throw new Error("cloudflare_request_failed");
  const response = await accountCall(token, "POST", path, JSON.stringify({ enabled, previews_enabled: previews === true }), "application/json");
  if (response.status === 401 || response.status === 403) throw new Error("host_write_unauthorized");
  if (!response.ok) throw new Error("cloudflare_request_failed");
  return { enabled, versionUrls: previews === true };
}

type RuleTarget = { zoneId: string; rulesetId: string; ruleId: string; host: string; hosts: string[] };

type RuleUpdate = { name: unknown; path: unknown; expression: unknown; enabled: unknown; config: unknown };

async function createRule(
  token: string,
  input: { zoneId: string; phase: string; host: string; hosts: string[]; name: unknown; path: unknown; config: unknown },
): Promise<{ ok: true; rule: HostRule }> {
  const name = ruleName(input.name);
  const path = pathFilter(input.path);
  if (!name || path === null) throw new Error("invalid_input");
  const expression = withHostLock(path, input.hosts);
  if (!ruleOwnedByProject(expression, input.hosts)) throw new Error("invalid_input");
  const rule = newRule(input.phase, name, expression, configOf(input.config));
  if (!rule) throw new Error("invalid_input");
  const label = PHASE_LABELS.get(input.phase) ?? input.phase;
  const entry = await zoneCall<{ id?: string; rules?: CfRule[] }>(token, "GET", entrypointPath(input.zoneId, input.phase));
  if (entry.status === 401 || entry.status === 403) throw new Error("host_write_unauthorized");
  if (entry.status === 404) {
    // No ruleset for this phase yet, so PUT the entrypoint with only the new rule.
    const created = await zoneCall<{ id?: string; rules?: CfRule[] }>(
      token,
      "PUT",
      entrypointPath(input.zoneId, input.phase),
      JSON.stringify({ rules: [rule] }),
    );
    if (created.status === 401 || created.status === 403) throw new Error("host_write_unauthorized");
    if (!rulesetOk(created.status, created.body)) throw new Error("cloudflare_request_failed");
    const written = writtenRule(created.body?.result, rule);
    return { ok: true, rule: ruleRow(written, label, input.zoneId, created.body?.result?.id ?? "", input.host) };
  }
  const ruleset = rulesetId(entry.body?.result?.id);
  if (entry.status !== 200 || !ruleset) throw new Error("cloudflare_request_failed");
  const posted = await zoneCall<CfRule | { rules?: CfRule[] }>(token, "POST", rulesCollectionPath(input.zoneId, ruleset), JSON.stringify(rule));
  if (posted.status === 401 || posted.status === 403) throw new Error("host_write_unauthorized");
  if (!rulesetOk(posted.status, posted.body)) throw new Error("cloudflare_request_failed");
  return { ok: true, rule: ruleRow(writtenRule(posted.body?.result, rule), label, input.zoneId, ruleset, input.host) };
}

async function updateRule(token: string, target: RuleTarget, input: RuleUpdate): Promise<{ ok: true; rule: HostRule }> {
  const live = await readRulesetRule(token, target);
  if (!live) throw new Error("not_found");
  // Shared rules are visible but never writable.
  if (!ruleOwnedByProject(live.expression ?? "", target.hosts)) throw new Error("invalid_input");
  const name = ruleName(input.name);
  if (input.name != null && input.name !== "" && !name) throw new Error("invalid_input");
  const path = pathFilter(input.path);
  if (path === null) throw new Error("invalid_input");
  const body = typeof input.expression === "string" ? stripHostFilter(input.expression.trim()) : path || stripHostFilter(live.expression ?? "");
  const expression = withHostLock(body, target.hosts);
  if (!expression || !ruleOwnedByProject(expression, target.hosts)) throw new Error("invalid_input");
  if (!applyConfig(live, configOf(input.config))) throw new Error("invalid_input");
  const merged = ruleBody(live, expression, name, typeof input.enabled === "boolean" ? input.enabled : null);
  return { ok: true, rule: await patchRule(token, target, merged) };
}

async function enableRule(token: string, target: RuleTarget, enabled: boolean): Promise<{ ok: true; rule: HostRule }> {
  const live = await readRulesetRule(token, target);
  if (!live) throw new Error("not_found");
  if (!ruleOwnedByProject(live.expression ?? "", target.hosts)) throw new Error("invalid_input");
  const merged = ruleBody(live, live.expression ?? "", "", enabled);
  return { ok: true, rule: await patchRule(token, target, merged) };
}

async function deleteRule(token: string, target: RuleTarget): Promise<{ ok: true; deleted: string }> {
  const live = await readRulesetRule(token, target);
  if (!live) throw new Error("not_found");
  if (!ruleOwnedByProject(live.expression ?? "", target.hosts)) throw new Error("invalid_input");
  const removed = await zoneCall<unknown>(token, "DELETE", ruleItemPath(target.zoneId, target.rulesetId, target.ruleId));
  if (removed.status === 401 || removed.status === 403) throw new Error("host_write_unauthorized");
  if ((removed.status !== 200 && removed.status !== 204 && removed.status !== 404) || removed.body?.success === false) {
    throw new Error("cloudflare_request_failed");
  }
  return { ok: true, deleted: target.ruleId };
}

async function patchRule(token: string, target: RuleTarget, body: Record<string, unknown>): Promise<HostRule> {
  const patched = await zoneCall<CfRule | { rules?: CfRule[] }>(
    token,
    "PATCH",
    ruleItemPath(target.zoneId, target.rulesetId, target.ruleId),
    JSON.stringify(body),
  );
  if (patched.status === 401 || patched.status === 403) throw new Error("host_write_unauthorized");
  if (!rulesetOk(patched.status, patched.body)) throw new Error("cloudflare_request_failed");
  const written = writtenRule(patched.body?.result, body, target.ruleId);
  return ruleRow(written, actionLabel(written.action), target.zoneId, target.rulesetId, target.host);
}

// The live rule carries action and action_parameters, so a PATCH never drops what we do not edit.
// The Flarepunk canonical redirect stays on the Zone Canonical host toggle.
async function readRulesetRule(token: string, target: RuleTarget): Promise<CfRule | null> {
  const response = await zoneCall<{ rules?: CfRule[] }>(token, "GET", `/zones/${target.zoneId}/rulesets/${target.rulesetId}`);
  if (response.status === 401 || response.status === 403) throw new Error("host_write_unauthorized");
  if (response.status === 404) return null;
  if (response.status !== 200 || !response.body?.result) throw new Error("cloudflare_request_failed");
  const rule = (response.body.result.rules ?? []).find((item) => item.id === target.ruleId) ?? null;
  if (rule && isFlarepunkRule(rule)) throw new Error("invalid_input");
  return rule;
}

function ruleBody(live: CfRule, expression: string, name: string, enabled: boolean | null): Record<string, unknown> {
  const body: Record<string, unknown> = { ...live, expression };
  if (name) body.description = name;
  if (enabled != null) body.enabled = enabled;
  delete body.id;
  delete body.version;
  delete body.last_updated;
  return body;
}

function writtenRule(result: unknown, fallback: CfRule, ruleId?: string): CfRule {
  if (!result || typeof result !== "object") return fallback;
  const row = result as CfRule & { rules?: CfRule[] };
  if (!Array.isArray(row.rules)) return row;
  const wanted = ruleId ?? fallback.id;
  const found = wanted ? row.rules.find((item) => item.id === wanted) : undefined;
  return found ?? row.rules[row.rules.length - 1] ?? fallback;
}

function ruleRow(rule: CfRule, phase: string, zoneId: string, rulesetId: string, host: string): HostRule {
  const expression = rule.expression ?? "";
  return {
    phase,
    name: rule.description?.trim() || rule.ref?.trim() || phase,
    summary: ruleSummary(rule),
    scope: scopeOf(expression, host),
    decision: decisionOf(rule),
    id: rule.id,
    rulesetId: rulesetId || undefined,
    zoneId,
    enabled: rule.enabled !== false,
    expression,
  };
}

function actionLabel(action: string | undefined): string {
  if (action === "set_config") return PHASE_LABELS.get("http_config_settings") ?? "Config rule";
  if (action === "route") return PHASE_LABELS.get("http_request_origin") ?? "Origin rule";
  if (action === "set_cache_settings") return PHASE_LABELS.get("http_request_cache_settings") ?? "Cache rule";
  if (action === "redirect") return PHASE_LABELS.get("http_request_dynamic_redirect") ?? "Redirect";
  return "Rule";
}

function rulesetOk(status: number, body: { success?: boolean } | null): boolean {
  return (status === 200 || status === 201) && body?.success !== false;
}

function entrypointPath(zoneId: string, phase: string): string {
  return `/zones/${zoneId}/rulesets/phases/${phase}/entrypoint`;
}

function rulesCollectionPath(zoneId: string, rulesetId: string): string {
  return `/zones/${zoneId}/rulesets/${rulesetId}/rules`;
}

function ruleItemPath(zoneId: string, rulesetId: string, ruleId: string): string {
  return `/zones/${zoneId}/rulesets/${rulesetId}/rules/${ruleId}`;
}

type ZoneMethod = "GET" | "PATCH" | "POST" | "PUT" | "DELETE";

// Zone writes only. Paths are allowlisted so a bad id can never reach another zone resource.
const ZONE_SETTINGS_PATH = /^\/zones\/[a-f0-9]{32}\/settings\/(?:ssl|min_tls_version|always_use_https)$/i;
const ZONE_RULESET_PATH =
  /^\/zones\/[a-f0-9]{32}\/rulesets\/(?:phases\/(?:http_config_settings|http_request_origin|http_request_cache_settings|http_request_dynamic_redirect)\/entrypoint|[a-f0-9]{32}(?:\/rules(?:\/[a-f0-9]{32})?)?)$/i;

async function zoneCall<T>(token: string, method: ZoneMethod, path: string, body?: string): Promise<{ status: number; body: Envelope<T> | null }> {
  assertZoneCall(method, path);
  const response = await fetch(`${API}${path}`, {
    method,
    body,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as Envelope<T> | null };
}

function assertZoneCall(method: ZoneMethod, path: string) {
  const pathname = path.split("?")[0] ?? path;
  const id = pathname.split("/")[2] ?? "";
  if (!ZONE_ID.test(id)) throw new Error("invalid_input");
  if (method === "PATCH" && ZONE_SETTINGS_PATH.test(pathname)) return;
  const dns = pathname.match(/^\/zones\/[a-f0-9]{32}\/dns_records(?:\/([a-f0-9]{32}))?$/i);
  if (dns) {
    const recordId = dns[1];
    if (!recordId && (method === "GET" || method === "POST")) return;
    if (recordId && (method === "PATCH" || method === "DELETE")) return;
    throw new Error("invalid_input");
  }
  const match = ZONE_RULESET_PATH.exec(pathname);
  if (!match) throw new Error("invalid_input");
  const phaseEntrypoint = /\/rulesets\/phases\//.test(pathname);
  if (phaseEntrypoint) {
    // PUT replaces every rule in the phase, so it is used only when the entrypoint does not exist yet.
    if (method === "GET" || method === "PUT") return;
    throw new Error("invalid_input");
  }
  const ruleItem = /\/rules\/[a-f0-9]{32}$/i.test(pathname);
  const ruleCollection = /\/rules$/i.test(pathname);
  if (method === "GET" && !ruleItem && !ruleCollection) return;
  if (method === "POST" && ruleCollection) return;
  if ((method === "PATCH" || method === "DELETE") && ruleItem) return;
  throw new Error("invalid_input");
}

type CfRule = {
  id?: string;
  ref?: string;
  description?: string;
  enabled?: boolean;
  expression?: string;
  action?: string;
  action_parameters?: Record<string, unknown>;
};

const HOST_ONLY_ATOM = /\bhttp\.host\b\s*(?:eq|ne|contains|wildcard|matches)\s*(?:"(?:[^"\\]|\\.)*"|\{[^}]*\})/gi;

// Drops a leading host-only group so an edit re-locks to the chosen hosts instead of nesting filters.
function stripHostFilter(expression: string): string {
  const trimmed = expression.trim();
  if (!trimmed.startsWith("(")) return trimmed;
  const end = matchingParen(trimmed, 0);
  if (end < 0) return trimmed;
  if (!hostOnlyGroup(trimmed.slice(1, end))) return trimmed;
  return trimmed.slice(end + 1).trim().replace(/^and\b/i, "").trim();
}

function matchingParen(input: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let index = start; index < input.length; index += 1) {
    const char = input[index];
    if (quoted) {
      if (char === "\\") index += 1;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function hostOnlyGroup(group: string): boolean {
  if (!/\bhttp\.host\b/i.test(group)) return false;
  return group.replace(HOST_ONLY_ATOM, " ").replace(/\b(?:and|or|not)\b/gi, " ").replace(/[()\s]/g, "") === "";
}

function pathFilter(value: unknown): string | null {
  if (value == null || value === "") return "";
  if (typeof value !== "string") return null;
  const path = value.trim();
  if (!path) return "";
  if (!path.startsWith("/") || path.length > 200 || /["\\]/.test(path)) return null;
  return `http.request.uri.path ${/[*?]/.test(path) ? "wildcard" : "eq"} "${path}"`;
}

function ruleName(value: unknown): string {
  if (typeof value !== "string") return "";
  const name = value.trim().replace(/\s+/g, " ");
  return name.length > 0 && name.length <= 120 ? name : "";
}

function configOf(value: unknown): RuleConfig {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return {
    key: typeof raw.key === "string" ? raw.key : undefined,
    value: typeof raw.value === "string" ? raw.value : typeof raw.value === "boolean" ? String(raw.value) : undefined,
    originHost: typeof raw.originHost === "string" ? raw.originHost : undefined,
    cacheTtl: typeof raw.cacheTtl === "number" ? raw.cacheTtl : typeof raw.cacheTtl === "string" && raw.cacheTtl.trim() ? Number(raw.cacheTtl) : undefined,
    redirectTo: typeof raw.redirectTo === "string" ? raw.redirectTo : undefined,
  };
}

function newRule(phase: string, name: string, expression: string, config: RuleConfig): Record<string, unknown> | null {
  const base: Record<string, unknown> = { description: name, expression, enabled: true };
  if (phase === "http_config_settings") {
    const pair = configPair(config);
    if (!pair) return null;
    return { ...base, action: "set_config", action_parameters: { [pair.key]: pair.value } };
  }
  if (phase === "http_request_origin") {
    const origin = hostOfAddress(config.originHost);
    if (!origin) return null;
    return { ...base, action: "route", action_parameters: { origin: { host: origin } } };
  }
  if (phase === "http_request_cache_settings") {
    const ttl = cacheTtlOf(config.cacheTtl);
    if (ttl == null) return null;
    return { ...base, action: "set_cache_settings", action_parameters: { cache: true, edge_ttl: { mode: "override_origin", default: ttl } } };
  }
  if (phase === "http_request_dynamic_redirect") {
    const target = redirectTarget(config.redirectTo);
    if (!target) return null;
    return { ...base, action: "redirect", action_parameters: { from_value: { status_code: 301, preserve_query_string: true, target_url: { value: target } } } };
  }
  return null;
}

// Merges only the fields the editor exposes; anything blank keeps the live value.
function applyConfig(rule: CfRule, config: RuleConfig): boolean {
  const params = rule.action_parameters ?? {};
  if (rule.action === "set_config") {
    if (config.key == null && config.value == null) return true;
    const pair = configPair(config);
    if (!pair) return false;
    rule.action_parameters = { ...params, [pair.key]: pair.value };
    return true;
  }
  if (rule.action === "route") {
    if (config.originHost == null || config.originHost === "") return true;
    const origin = hostOfAddress(config.originHost);
    if (!origin) return false;
    rule.action_parameters = { ...params, origin: { ...(asObject(params.origin) ?? {}), host: origin } };
    return true;
  }
  if (rule.action === "set_cache_settings") {
    if (config.cacheTtl == null) return true;
    const ttl = cacheTtlOf(config.cacheTtl);
    if (ttl == null) return false;
    rule.action_parameters = { ...params, edge_ttl: { ...(asObject(params.edge_ttl) ?? {}), mode: "override_origin", default: ttl } };
    return true;
  }
  if (rule.action === "redirect") {
    if (config.redirectTo == null || config.redirectTo === "") return true;
    const target = redirectTarget(config.redirectTo);
    if (!target) return false;
    rule.action_parameters = { ...params, from_value: { ...(asObject(params.from_value) ?? {}), target_url: { value: target } } };
    return true;
  }
  // execute / skip / block and any other action keep their parameters untouched.
  return true;
}

function configPair(config: RuleConfig): { key: string; value: string | boolean } | null {
  const key = typeof config.key === "string" ? config.key.trim().toLowerCase() : "";
  if (!(CONFIG_KEYS as readonly string[]).includes(key)) return null;
  const raw = typeof config.value === "string" ? config.value.trim() : "";
  if (!raw || raw.length > 60 || /["\\]/.test(raw)) return null;
  if (!(CONFIG_BOOLEAN_KEYS as readonly string[]).includes(key)) return { key, value: raw };
  if (raw === "on" || raw === "true") return { key, value: true };
  if (raw === "off" || raw === "false") return { key, value: false };
  return null;
}

function cacheTtlOf(value: unknown): number | null {
  const ttl = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(ttl) || ttl < 0 || ttl > MAX_RULESET_TTL) return null;
  return Math.round(ttl);
}

function redirectTarget(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const target = value.trim();
  if (target.length > 300 || !/^https?:\/\/[^\s"\\]+$/i.test(target)) return null;
  return target;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function expressionMatches(expression: string, host: string): boolean {
  const lower = expression.toLowerCase();
  if (!lower.includes("http.host") && !lower.includes("http.request.full_uri")) return true;
  return lower.includes(host.toLowerCase());
}

function scopeOf(expression: string, host: string): string {
  const path = expression.match(/http\.request\.uri\.path\s+(?:eq|wildcard|matches)\s+"([^"]+)"/i)?.[1] ?? "";
  const literals = [...new Set([...expression.matchAll(/http\.host\s+eq\s+"([^"]+)"/gi)].map((match) => (match[1] ?? "").toLowerCase()))].filter(Boolean);
  const hosts = literals.length > 0 ? literals : [host];
  if (!path) return hosts.join(", ");
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return hosts.length === 1 ? `${hosts[0]}${suffix}` : `${hosts.join(", ")}${suffix}`;
}

function ruleSummary(rule: CfRule): string {
  if (rule.action === "set_config") return configSummary(rule.action_parameters);
  if (rule.action === "route") return originSummary(rule.action_parameters);
  if (rule.action === "set_cache_settings") return cacheSummary(rule.action_parameters);
  if (rule.action === "redirect") return "Redirect";
  return rule.action ?? "Rule";
}

function configSummary(params: Record<string, unknown> | undefined): string {
  if (!params) return "Configuration";
  const parts = Object.entries(params)
    .filter(([, value]) => value === false || value === true || typeof value === "string")
    .slice(0, 3)
    .map(([key, value]) => `${key}: ${value === false ? "off" : value === true ? "on" : String(value)}`);
  return parts.join(" · ") || "Configuration";
}

function originSummary(params: Record<string, unknown> | undefined): string {
  const header = typeof params?.host_header === "string" ? params.host_header : null;
  const origin = params && typeof params === "object" && "origin" in params ? params.origin : null;
  if (origin && typeof origin === "object" && origin && "host" in origin && typeof (origin as { host?: unknown }).host === "string") {
    return `host → ${(origin as { host: string }).host}`;
  }
  return header ? `host → ${header}` : "Origin";
}

function cacheSummary(params: Record<string, unknown> | undefined): string {
  const ttl = params && typeof params.edge_ttl === "object" && params.edge_ttl && "default" in (params.edge_ttl as object)
    ? Number((params.edge_ttl as { default?: number }).default)
    : null;
  if (ttl && Number.isFinite(ttl)) return `Edge TTL ${ttl}s`;
  return "Cache settings";
}

function decisionOf(rule: CfRule): string | null {
  if (rule.action === "set_config") return "Setting skipped";
  if (rule.action === "route") return "Worker fetch() rerouted";
  if (rule.action === "set_cache_settings") return "Cached at the edge";
  if (rule.action === "redirect") return "Redirect";
  return rule.action ?? null;
}

function certType(value: string | undefined): string | null {
  if (!value) return null;
  if (value === "universal") return "Universal";
  if (value === "advanced") return "Advanced";
  if (value === "custom") return "Custom";
  return capitalize(value);
}

function onOff(value: string | undefined): OnOff | null {
  if (value === "on") return "On";
  if (value === "off") return "Off";
  return null;
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
