import type { InfraDocument } from "./infra-cache.ts";

// Zone writes stay here. cfCall is GET-or-GraphQL only, and accountCall is /accounts/ only.
// The trailing dot is the same host, but it misses the Worker account rewrite, so the user bearer is used as sent.
const API = "https://api.cloudflare.com./client/v4";
const ZONE_ID = /^[a-f0-9]{32}$/i;

export type DefaultSetting = "https" | "bot_fight" | "canonical" | "waf";
export type OnOff = "On" | "Off" | "Unavailable";

// Stable identifiers on the zone redirect rule. The live Rules row matches these; the expression is not cached.
export const CANONICAL_RULE_REF = "flarepunk_canonical_host";
export const CANONICAL_RULE_DESCRIPTION = "Flarepunk canonical host";
const REDIRECT_PHASE = "http_request_dynamic_redirect";
// Zone managed WAF is this phase's execute rules, not a boolean setting and not custom WAF.
const MANAGED_WAF_PHASE = "http_request_firewall_managed";
// Cloudflare Managed Ruleset. Documented id; do not deploy OWASP or custom rules from this switch.
const CLOUDFLARE_MANAGED_RULESET = "efb7b8c949ac4650a09736fc376e9aee";
const RULESET_ID = /^[a-f0-9]{32}$/i;

export type EligibleZone = {
  zoneId: string;
  zoneName: string;
  paused: boolean;
  https: OnOff;
  bots: OnOff;
};

export type BotProducts = {
  reconnect: boolean;
  zones: { zoneId: string; paidBot: boolean; fightMode: "on" | "off" | "unknown" }[];
};

export type CanonicalPlan = {
  sourceHost: string;
  targetHost: string;
  target: "apex" | "www";
};

export type CanonicalZone = {
  zoneId: string;
  state: OnOff;
  sourceHost: string;
  targetHost: string;
  missing: string[];
  dnsKnown: boolean;
};

export type CanonicalRead = {
  reconnect: boolean;
  zones: CanonicalZone[];
};

export type WafZone = {
  zoneId: string;
  state: OnOff;
};

export type WafRead = {
  reconnect: boolean;
  zones: WafZone[];
};

export type DefaultWrite =
  | {
      ok: true;
      zoneId: string;
      zoneName: string;
      https?: "On" | "Off";
      bots?: "On" | "Off";
      paidBot?: boolean;
      canonical?: "On" | "Off";
      sourceHost?: string;
      targetHost?: string;
      waf?: "On" | "Off";
    }
  | {
      ok: false;
      error: "invalid_input" | "not_eligible" | "zone_paused" | "reconnect" | "unavailable" | "write_failed" | "paid_bot" | "dns_missing";
      zoneId?: string;
      zoneName?: string;
      https?: OnOff;
      bots?: OnOff;
      paidBot?: boolean;
      missing?: string[];
      sourceHost?: string;
      targetHost?: string;
    };

type BotConfig = {
  fight_mode?: boolean;
  enable_js?: boolean;
  using_latest_model?: boolean;
  sbfm_definitely_automated?: string;
  sbfm_likely_automated?: string;
  sbfm_verified_bots?: string;
  sbfm_static_resource_protection?: boolean;
};

type Envelope<T> = { success?: boolean; result?: T; errors?: { code?: number; message?: string }[]; result_info?: { total_count?: number } };

type RedirectRule = {
  id?: string;
  ref?: string;
  description?: string;
  enabled?: boolean;
  expression?: string;
  action_parameters?: { from_value?: { target_url?: { expression?: string; value?: string } } };
};

type RulesetBody = { id?: string; rules?: RedirectRule[] };
type WafRule = { id?: string; action?: string; enabled?: boolean; action_parameters?: { id?: string } };
type WafRuleset = { id?: string; rules?: WafRule[] };
type DnsRow = { name?: string; type?: string };

// Same label as the route WAF column. 404 and a phase with no enabled execute rule are Off. No plan read.
export function managedWafLabel(status: number, body: { result?: { rules?: { action?: string; enabled?: boolean }[] } } | null): OnOff {
  if (status === 404) return "Off";
  if (status !== 200 || !body?.result) return "Unavailable";
  const enabled = (body.result.rules ?? []).some((rule) => rule.action === "execute" && rule.enabled !== false);
  return enabled ? "On" : "Off";
}

// Proxied production zones that own a scanned host. workers.dev, preview, and DNS-only are out.
// A paused zone is listed so the panel can disable it; writes still refuse it.
export function eligibleDefaultZones(document: InfraDocument): EligibleZone[] {
  const zones = new Map<string, EligibleZone>();
  for (const route of document.routes) {
    if (route.env.toLowerCase() !== "production") continue;
    if (route.type === "workers.dev" || route.type === "Version URL") continue;
    const host = route.address.split("/")[0]?.trim().toLowerCase().replace(/\.$/, "") ?? "";
    if (!host || host.endsWith(".workers.dev")) continue;
    if (!ZONE_ID.test(route.zoneId)) continue;
    if (!route.cdn.startsWith("Proxied")) continue;
    const https = onOff(route.https);
    const bots = onOff(route.bots);
    const existing = zones.get(route.zoneId);
    if (!existing) {
      zones.set(route.zoneId, {
        zoneId: route.zoneId,
        zoneName: route.zoneName || "this zone",
        paused: route.zone === "Paused",
        https,
        bots,
      });
      continue;
    }
    if (route.zoneName) existing.zoneName = route.zoneName;
    if (route.zone === "Paused") existing.paused = true;
    existing.https = mergeOnOff(existing.https, https);
    existing.bots = mergeOnOff(existing.bots, bots);
  }
  return [...zones.values()].sort((a, b) => a.zoneName.localeCompare(b.zoneName));
}

export async function readBotProducts(token: string, zoneIds: string[]): Promise<BotProducts> {
  const ids = zoneIds.filter((id) => ZONE_ID.test(id));
  if (ids.length === 0) return { reconnect: false, zones: [] };
  let reconnect = false;
  const zones = await Promise.all(
    ids.map(async (zoneId) => {
      try {
        const response = await zoneCall<BotConfig>(token, "GET", botPath(zoneId));
        if (response.status === 401 || response.status === 403) {
          reconnect = true;
          return { zoneId, paidBot: false, fightMode: "unknown" as const };
        }
        if (response.status !== 200 || !response.body?.result) return { zoneId, paidBot: false, fightMode: "unknown" as const };
        const config = response.body.result;
        return {
          zoneId,
          paidBot: paidBotOn(config),
          fightMode: config.fight_mode === true ? ("on" as const) : config.fight_mode === false ? ("off" as const) : ("unknown" as const),
        };
      } catch {
        return { zoneId, paidBot: false, fightMode: "unknown" as const };
      }
    }),
  );
  if (reconnect) return { reconnect: true, zones: [] };
  return { reconnect: false, zones };
}

export function isFlarepunkRule(rule: { ref?: string; description?: string }): boolean {
  return rule.ref === CANONICAL_RULE_REF || rule.description?.trim() === CANONICAL_RULE_DESCRIPTION;
}

// Apex unless this zone's production custom domain is already www (and apex is not).
export function canonicalPlan(document: InfraDocument, zone: EligibleZone): CanonicalPlan | null {
  const apex = zone.zoneName.trim().toLowerCase().replace(/\.$/, "");
  if (!hostOk(apex)) return null;
  const www = `www.${apex}`;
  if (!hostOk(www)) return null;
  const custom = new Set<string>();
  for (const route of document.routes) {
    if (route.zoneId !== zone.zoneId) continue;
    if (route.env.toLowerCase() !== "production") continue;
    if (route.type !== "Custom domain" || route.enabled === false) continue;
    const host = route.address.split("/")[0]?.trim().toLowerCase().replace(/\.$/, "") ?? "";
    if (host) custom.add(host);
  }
  if (custom.has(www) && !custom.has(apex)) return { sourceHost: apex, targetHost: www, target: "www" };
  return { sourceHost: www, targetHost: apex, target: "apex" };
}

export async function readCanonicalHosts(token: string, document: InfraDocument, zones: EligibleZone[]): Promise<CanonicalRead> {
  if (zones.length === 0) return { reconnect: false, zones: [] };
  let reconnect = false;
  const read = await Promise.all(
    zones.map(async (zone) => {
      try {
        const plan = canonicalPlan(document, zone);
        if (!plan) return { zoneId: zone.zoneId, state: "Unavailable" as const, sourceHost: "", targetHost: "", missing: [], dnsKnown: false };
        const [entry, dns] = await Promise.all([
          zoneCall<RulesetBody>(token, "GET", entrypointPath(zone.zoneId)),
          dnsFor(token, zone.zoneId, [plan.sourceHost, plan.targetHost]),
        ]);
        if (entry.status === 401 || entry.status === 403 || dns === "denied") {
          reconnect = true;
          return { zoneId: zone.zoneId, state: "Unavailable" as const, sourceHost: plan.sourceHost, targetHost: plan.targetHost, missing: [], dnsKnown: false };
        }
        const rule = entry.status === 404 ? null : enabledCanonical(entry);
        if (entry.status !== 404 && (entry.status !== 200 || !entry.body?.result)) {
          return { zoneId: zone.zoneId, state: "Unavailable" as const, sourceHost: plan.sourceHost, targetHost: plan.targetHost, missing: [], dnsKnown: dns !== "unknown" };
        }
        const live = rule ? directionFromRule(rule) : null;
        const missing = dns === "unknown" ? [] : [plan.sourceHost, plan.targetHost].filter((host) => !dns.present.includes(host));
        return {
          zoneId: zone.zoneId,
          state: rule ? ("On" as const) : ("Off" as const),
          sourceHost: live?.sourceHost ?? plan.sourceHost,
          targetHost: live?.targetHost ?? plan.targetHost,
          missing,
          dnsKnown: dns !== "unknown",
        };
      } catch {
        return { zoneId: zone.zoneId, state: "Unavailable" as const, sourceHost: "", targetHost: "", missing: [], dnsKnown: false };
      }
    }),
  );
  if (reconnect) return { reconnect: true, zones: read.map((zone) => ({ ...zone, state: "Unavailable", missing: [], dnsKnown: false })) };
  return { reconnect: false, zones: read };
}

export async function readManagedWafZones(token: string, zones: EligibleZone[]): Promise<WafRead> {
  if (zones.length === 0) return { reconnect: false, zones: [] };
  let reconnect = false;
  const read = await Promise.all(
    zones.map(async (zone) => {
      try {
        const entry = await zoneCall<WafRuleset>(token, "GET", wafEntrypointPath(zone.zoneId));
        if (entry.status === 401 || entry.status === 403) {
          reconnect = true;
          return { zoneId: zone.zoneId, state: "Unavailable" as const };
        }
        return { zoneId: zone.zoneId, state: managedWafLabel(entry.status, entry.body?.result ? { result: entry.body.result } : null) };
      } catch {
        return { zoneId: zone.zoneId, state: "Unavailable" as const };
      }
    }),
  );
  if (reconnect) return { reconnect: true, zones: read.map((zone) => ({ ...zone, state: "Unavailable" })) };
  return { reconnect: false, zones: read };
}

export async function writeEdgeDefault(token: string, document: InfraDocument, body: Record<string, unknown>): Promise<DefaultWrite> {
  const zoneId = String(body.zoneId ?? "");
  const setting = body.setting === "https" || body.setting === "bot_fight" || body.setting === "canonical" || body.setting === "waf" ? body.setting : null;
  const value = body.value === "on" || body.value === "off" ? body.value : null;
  if (!ZONE_ID.test(zoneId) || !setting || !value) return { ok: false, error: "invalid_input" };
  const zone = eligibleDefaultZones(document).find((item) => item.zoneId === zoneId);
  if (!zone) return { ok: false, error: "not_eligible" };
  if (zone.paused) return { ok: false, error: "zone_paused", zoneId, zoneName: zone.zoneName };
  if (setting === "https") return writeHttps(token, zone, value);
  if (setting === "bot_fight") return writeBotFight(token, zone, value);
  if (setting === "waf") return writeWaf(token, zone, value);
  return writeCanonical(token, document, zone, value);
}

async function writeHttps(token: string, zone: EligibleZone, value: "on" | "off"): Promise<DefaultWrite> {
  // Zone setting only. Do not also create an HTTPS redirect rule.
  const response = await zoneCall<{ value?: string }>(token, "PATCH", httpsPath(zone.zoneId), JSON.stringify({ value }));
  if (response.status === 401 || response.status === 403) return denied(zone);
  const written = strictOnOff(response.body?.result?.value) ?? (response.body?.success === true ? (value === "on" ? "On" : "Off") : null);
  if (response.status !== 200 || response.body?.success === false || !written) return { ok: false, error: "write_failed", zoneId: zone.zoneId, zoneName: zone.zoneName };
  return { ok: true, zoneId: zone.zoneId, zoneName: zone.zoneName, https: written };
}

async function writeBotFight(token: string, zone: EligibleZone, value: "on" | "off"): Promise<DefaultWrite> {
  const current = await zoneCall<BotConfig>(token, "GET", botPath(zone.zoneId));
  if (current.status === 401 || current.status === 403) return denied(zone);
  if (current.status !== 200 || !current.body?.result || current.body.success === false) {
    return { ok: false, error: "unavailable", zoneId: zone.zoneId, zoneName: zone.zoneName };
  }
  const config = current.body.result;
  if (paidBotOn(config)) {
    return { ok: false, error: "paid_bot", zoneId: zone.zoneId, zoneName: zone.zoneName, https: zone.https, bots: "On", paidBot: true };
  }
  if (typeof config.fight_mode !== "boolean") {
    return { ok: false, error: "unavailable", zoneId: zone.zoneId, zoneName: zone.zoneName };
  }
  // Bot Fight Mode only. Do not send Super Bot Fight or Bot Management fields.
  const response = await zoneCall<BotConfig>(token, "PUT", botPath(zone.zoneId), JSON.stringify({ fight_mode: value === "on" }));
  if (response.status === 401 || response.status === 403) return denied(zone);
  const fight = response.body?.result?.fight_mode;
  const written = fight === true ? "On" : fight === false ? "Off" : value === "on" ? "On" : "Off";
  if ((response.status !== 200 && response.status !== 201) || response.body?.success === false) {
    return { ok: false, error: "write_failed", zoneId: zone.zoneId, zoneName: zone.zoneName };
  }
  return { ok: true, zoneId: zone.zoneId, zoneName: zone.zoneName, bots: written, paidBot: false };
}

async function writeCanonical(token: string, document: InfraDocument, zone: EligibleZone, value: "on" | "off"): Promise<DefaultWrite> {
  const plan = canonicalPlan(document, zone);
  if (!plan) return { ok: false, error: "unavailable", zoneId: zone.zoneId, zoneName: zone.zoneName };
  if (value === "on") {
    const dns = await dnsFor(token, zone.zoneId, [plan.sourceHost, plan.targetHost]);
    if (dns === "denied") return denied(zone);
    if (dns === "unknown") return { ok: false, error: "unavailable", zoneId: zone.zoneId, zoneName: zone.zoneName, sourceHost: plan.sourceHost, targetHost: plan.targetHost };
    const missing = [plan.sourceHost, plan.targetHost].filter((host) => !dns.present.includes(host));
    if (missing.length > 0) {
      return { ok: false, error: "dns_missing", zoneId: zone.zoneId, zoneName: zone.zoneName, missing, sourceHost: plan.sourceHost, targetHost: plan.targetHost };
    }
  }
  const entry = await zoneCall<RulesetBody>(token, "GET", entrypointPath(zone.zoneId));
  if (entry.status === 401 || entry.status === 403) return denied(zone);
  if (entry.status === 404) {
    if (value === "off") return canonicalOk(zone, "Off", plan);
    const created = await zoneCall<RulesetBody>(token, "PUT", entrypointPath(zone.zoneId), JSON.stringify({ rules: [canonicalRule(plan)] }));
    if (created.status === 401 || created.status === 403) return denied(zone);
    if (!rulesetOk(created.status, created.body)) return { ok: false, error: "write_failed", zoneId: zone.zoneId, zoneName: zone.zoneName };
    return canonicalOk(zone, "On", plan);
  }
  if (entry.status !== 200 || !entry.body?.result?.id || !RULESET_ID.test(entry.body.result.id)) {
    return { ok: false, error: "unavailable", zoneId: zone.zoneId, zoneName: zone.zoneName };
  }
  const rulesetId = entry.body.result.id;
  const matches = (entry.body.result.rules ?? []).filter((rule) => isFlarepunkRule(rule) && rule.id && RULESET_ID.test(rule.id));
  if ((entry.body.result.rules ?? []).some((rule) => isFlarepunkRule(rule) && (!rule.id || !RULESET_ID.test(rule.id)))) {
    return { ok: false, error: "unavailable", zoneId: zone.zoneId, zoneName: zone.zoneName };
  }
  if (value === "off") {
    for (const rule of matches) {
      const removed = await zoneCall<unknown>(token, "DELETE", ruleItemPath(zone.zoneId, rulesetId, rule.id as string));
      if (removed.status === 401 || removed.status === 403) return denied(zone);
      if ((removed.status !== 200 && removed.status !== 204 && removed.status !== 404) || removed.body?.success === false) {
        return { ok: false, error: "write_failed", zoneId: zone.zoneId, zoneName: zone.zoneName };
      }
    }
    return canonicalOk(zone, "Off", plan);
  }
  const body = JSON.stringify(canonicalRule(plan));
  if (matches.length === 0) {
    const posted = await zoneCall<RulesetBody>(token, "POST", rulesCollectionPath(zone.zoneId, rulesetId), body);
    if (posted.status === 401 || posted.status === 403) return denied(zone);
    if (!rulesetOk(posted.status, posted.body)) return { ok: false, error: "write_failed", zoneId: zone.zoneId, zoneName: zone.zoneName };
    return canonicalOk(zone, "On", plan);
  }
  const [first, ...rest] = matches;
  const patched = await zoneCall<RulesetBody>(token, "PATCH", ruleItemPath(zone.zoneId, rulesetId, first.id as string), body);
  if (patched.status === 401 || patched.status === 403) return denied(zone);
  if (!rulesetOk(patched.status, patched.body)) return { ok: false, error: "write_failed", zoneId: zone.zoneId, zoneName: zone.zoneName };
  for (const extra of rest) {
    const removed = await zoneCall<unknown>(token, "DELETE", ruleItemPath(zone.zoneId, rulesetId, extra.id as string));
    if (removed.status === 401 || removed.status === 403) return denied(zone);
    if ((removed.status !== 200 && removed.status !== 204 && removed.status !== 404) || removed.body?.success === false) {
      return { ok: false, error: "write_failed", zoneId: zone.zoneId, zoneName: zone.zoneName };
    }
  }
  return canonicalOk(zone, "On", plan);
}

async function writeWaf(token: string, zone: EligibleZone, value: "on" | "off"): Promise<DefaultWrite> {
  // Managed phase only. Never http_request_firewall_custom, and never a plan/entitlement read.
  const entry = await zoneCall<WafRuleset>(token, "GET", wafEntrypointPath(zone.zoneId));
  if (entry.status === 401 || entry.status === 403) return denied(zone);
  if (entry.status === 404) {
    if (value === "off") return wafOk(zone, "Off");
    // PUT replaces the phase. Only used when the entrypoint does not exist.
    const created = await zoneCall<WafRuleset>(token, "PUT", wafEntrypointPath(zone.zoneId), JSON.stringify({ rules: [managedExecuteRule()] }));
    if (created.status === 401 || created.status === 403) return denied(zone);
    if (!rulesetOk(created.status, created.body)) return wafFailed(zone);
    return wafOk(zone, "On");
  }
  if (entry.status !== 200 || !entry.body?.result?.id || !RULESET_ID.test(entry.body.result.id)) {
    return { ok: false, error: "unavailable", zoneId: zone.zoneId, zoneName: zone.zoneName };
  }
  const rulesetId = entry.body.result.id;
  const executes = (entry.body.result.rules ?? []).filter((rule) => rule.action === "execute");
  if (executes.some((rule) => !rule.id || !RULESET_ID.test(rule.id))) {
    return { ok: false, error: "unavailable", zoneId: zone.zoneId, zoneName: zone.zoneName };
  }
  if (value === "off") {
    // Off writes enabled:false on every execute rule. A missing phase is already Off. Skip rules and custom WAF stay.
    for (const rule of executes) {
      const patched = await patchRuleEnabled(token, zone, rulesetId, rule.id as string, false);
      if (!patched.ok) return patched;
    }
    return wafOk(zone, "Off");
  }
  const managed = executes.filter((rule) => rule.action_parameters?.id === CLOUDFLARE_MANAGED_RULESET);
  if (managed.length > 0) {
    for (const rule of managed.filter((rule) => rule.enabled === false)) {
      const patched = await patchRuleEnabled(token, zone, rulesetId, rule.id as string, true);
      if (!patched.ok) return patched;
    }
    return wafOk(zone, "On");
  }
  const posted = await zoneCall<WafRuleset>(token, "POST", rulesCollectionPath(zone.zoneId, rulesetId), JSON.stringify(managedExecuteRule()));
  if (posted.status === 401 || posted.status === 403) return denied(zone);
  if (!rulesetOk(posted.status, posted.body)) return wafFailed(zone);
  return wafOk(zone, "On");
}

async function patchRuleEnabled(token: string, zone: EligibleZone, rulesetId: string, ruleId: string, enabled: boolean): Promise<DefaultWrite> {
  const patched = await zoneCall<WafRuleset>(token, "PATCH", ruleItemPath(zone.zoneId, rulesetId, ruleId), JSON.stringify({ enabled }));
  if (patched.status === 401 || patched.status === 403) return denied(zone);
  if (!rulesetOk(patched.status, patched.body)) return wafFailed(zone);
  return wafOk(zone, enabled ? "On" : "Off");
}

function wafOk(zone: EligibleZone, waf: "On" | "Off"): DefaultWrite {
  return { ok: true, zoneId: zone.zoneId, zoneName: zone.zoneName, waf };
}

function wafFailed(zone: EligibleZone): DefaultWrite {
  return { ok: false, error: "write_failed", zoneId: zone.zoneId, zoneName: zone.zoneName };
}

function managedExecuteRule(): Record<string, unknown> {
  return {
    action: "execute",
    expression: "true",
    enabled: true,
    description: "Execute the Cloudflare Managed Ruleset",
    action_parameters: { id: CLOUDFLARE_MANAGED_RULESET },
  };
}

function canonicalOk(zone: EligibleZone, canonical: "On" | "Off", plan: CanonicalPlan): DefaultWrite {
  return { ok: true, zoneId: zone.zoneId, zoneName: zone.zoneName, canonical, sourceHost: plan.sourceHost, targetHost: plan.targetHost };
}

function canonicalRule(plan: CanonicalPlan): Record<string, unknown> {
  return {
    ref: CANONICAL_RULE_REF,
    description: CANONICAL_RULE_DESCRIPTION,
    expression: `(http.host eq "${plan.sourceHost}")`,
    action: "redirect",
    enabled: true,
    action_parameters: {
      from_value: {
        status_code: 301,
        preserve_query_string: true,
        target_url: { expression: `concat("https://${plan.targetHost}", http.request.uri.path)` },
      },
    },
  };
}

function enabledCanonical(entry: { status: number; body: Envelope<RulesetBody> | null }): RedirectRule | null {
  if (entry.status !== 200 || !entry.body?.result) return null;
  return (entry.body.result.rules ?? []).find((rule) => isFlarepunkRule(rule) && rule.enabled !== false) ?? null;
}

function directionFromRule(rule: RedirectRule): { sourceHost: string; targetHost: string } | null {
  const source = rule.expression?.match(/http\.host eq "([a-z0-9.-]+)"/i)?.[1]?.toLowerCase();
  const from = rule.action_parameters?.from_value?.target_url;
  const target = (from?.expression ?? from?.value ?? "").match(/https?:\/\/([a-z0-9.-]+)/i)?.[1]?.toLowerCase();
  if (!source || !target || source === target || !hostOk(source) || !hostOk(target)) return null;
  return { sourceHost: source, targetHost: target };
}

type DnsLookup = { present: string[] } | "unknown" | "denied";

async function dnsFor(token: string, zoneId: string, hosts: string[]): Promise<DnsLookup> {
  const present: string[] = [];
  for (const host of hosts) {
    const response = await zoneCall<DnsRow[]>(token, "GET", `/zones/${zoneId}/dns_records?${new URLSearchParams({ name: host, per_page: "100" }).toString()}`);
    if (response.status === 401 || response.status === 403) return "denied";
    if (response.status !== 200 || !Array.isArray(response.body?.result)) return "unknown";
    const rows = response.body.result.filter((row) => !row.name || row.name.toLowerCase().replace(/\.$/, "") === host);
    const total = response.body.result_info?.total_count ?? rows.length;
    const address = rows.some((row) => {
      const kind = row.type?.toUpperCase();
      return kind === "A" || kind === "AAAA" || kind === "CNAME";
    });
    if (address) {
      present.push(host);
      continue;
    }
    if (rows.length === 0 && total <= rows.length) continue;
    if (rows.some((row) => !row.type) || total > response.body.result.length) return "unknown";
  }
  return { present };
}

function rulesetOk(status: number, body: { success?: boolean } | null): boolean {
  return (status === 200 || status === 201) && body?.success !== false;
}

function denied(zone: EligibleZone): DefaultWrite {
  return { ok: false, error: "reconnect", zoneId: zone.zoneId, zoneName: zone.zoneName };
}

function httpsPath(zoneId: string): string {
  return `/zones/${zoneId}/settings/always_use_https`;
}

function botPath(zoneId: string): string {
  return `/zones/${zoneId}/bot_management`;
}

function entrypointPath(zoneId: string): string {
  return `/zones/${zoneId}/rulesets/phases/${REDIRECT_PHASE}/entrypoint`;
}

function wafEntrypointPath(zoneId: string): string {
  return `/zones/${zoneId}/rulesets/phases/${MANAGED_WAF_PHASE}/entrypoint`;
}

function rulesCollectionPath(zoneId: string, rulesetId: string): string {
  return `/zones/${zoneId}/rulesets/${rulesetId}/rules`;
}

function ruleItemPath(zoneId: string, rulesetId: string, ruleId: string): string {
  return `/zones/${zoneId}/rulesets/${rulesetId}/rules/${ruleId}`;
}

async function zoneCall<T>(token: string, method: "GET" | "PATCH" | "PUT" | "POST" | "DELETE", path: string, body?: string): Promise<{ status: number; body: Envelope<T> | null }> {
  assertZonePath(method, path);
  const response = await fetch(`${API}${path}`, {
    method,
    body,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    signal: AbortSignal.timeout(15000),
  });
  const parsed = (await response.json().catch(() => null)) as Envelope<T> | null;
  const err = parsed?.errors?.[0];
  // Method, status and error code only: the path carries zone and host names and the message can echo them.
  console.log("edge_default", method, response.status, err?.code ?? "");
  if (response.status === 401 || response.status === 403) {
    console.error("edge_default_denied", method, response.status, err?.code ?? "");
  }
  return { status: response.status, body: parsed };
}

function assertZonePath(method: "GET" | "PATCH" | "PUT" | "POST" | "DELETE", path: string) {
  const pathname = path.split("?")[0] ?? path;
  const id = pathname.split("/")[2] ?? "";
  if (!ZONE_ID.test(id)) throw new Error("invalid_input");
  if (method === "PATCH" && pathname === httpsPath(id)) return;
  if ((method === "GET" || method === "PUT") && pathname === botPath(id)) return;
  // PUT entrypoint replaces every rule in the phase. Callers use it only when that phase is missing.
  if ((method === "GET" || method === "PUT") && pathname === entrypointPath(id)) return;
  if ((method === "GET" || method === "PUT") && pathname === wafEntrypointPath(id)) return;
  if (method === "GET" && pathname === `/zones/${id}/dns_records`) return;
  if (method === "POST" && /^\/zones\/[a-f0-9]{32}\/rulesets\/[a-f0-9]{32}\/rules$/i.test(pathname)) return;
  if ((method === "PATCH" || method === "DELETE") && /^\/zones\/[a-f0-9]{32}\/rulesets\/[a-f0-9]{32}\/rules\/[a-f0-9]{32}$/i.test(pathname)) return;
  throw new Error("method_not_allowed");
}

function hostOk(host: string): boolean {
  if (host.length > 253) return false;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host);
}

function onOff(value: unknown): OnOff {
  return strictOnOff(value) ?? "Unavailable";
}

function strictOnOff(value: unknown): "On" | "Off" | null {
  const text = String(value ?? "").toLowerCase();
  if (text === "on") return "On";
  if (text === "off") return "Off";
  return null;
}

function mergeOnOff(current: OnOff, next: OnOff): OnOff {
  if (current === "Unavailable") return next;
  if (next === "Unavailable" || next === current) return current;
  return "Unavailable";
}

// Same paid-product signals as the scan label. On means do not write fight_mode, which would downgrade it.
function paidBotOn(config: BotConfig): boolean {
  if (config.enable_js === true || config.using_latest_model === true || config.sbfm_static_resource_protection === true) return true;
  return [config.sbfm_definitely_automated, config.sbfm_likely_automated, config.sbfm_verified_bots].some((value) => value === "block" || value === "managed_challenge" || value === "challenge");
}
