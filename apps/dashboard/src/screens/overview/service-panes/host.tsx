import {
  CodeIcon,
  GlobeIcon,
  InfoIcon,
  ListNumbersIcon,
  LockSimpleIcon,
  PlusIcon,
  ShieldCheckIcon,
  StackIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  connectHostAnalytics,
  connectHostEdge,
  connectHostHealth,
  connectHostMinTls,
  connectHostRuleCreate,
  connectHostRuleDelete,
  connectHostRuleEnable,
  connectHostRuleUpdate,
  connectHostSsl,
  connectHostSubdomain,
  type HostAccess,
  type HostAnalytics,
  type HostDnsRecord,
  type HostHealth,
  type HostRule,
  type HostRuleConfig,
  type HostRulePhase,
} from "../../../service-apis/host.ts";
import type { Route, ZeroTrust, ZoneRules } from "../model.ts";
import { FormDialog, KebabMenu } from "./modal-shell.tsx";
import { IdRow, NameRow, SectionHead, SelectField, Skeleton, StatusDot } from "./shared.tsx";
import { cloudflareDashUrl } from "../dash-url.ts";

export type HostTab = "overview" | "redirects" | "rules";

const CHART_SKELETON = [42, 38, 33, 28, 26, 24, 27, 34, 46, 58, 68, 72, 78, 74, 70, 73, 86, 88, 82, 68, 60, 56, 48, 44];

export type HostPaneContext = {
  route: Route;
  routes: Route[];
  rules?: ZoneRules | null;
  zeroTrust?: ZeroTrust | null;
  cloudOrigin: string;
  preview: boolean;
  onRefresh?: () => void;
};

type Overlay = Partial<Pick<HostHealth, "ssl" | "minTls" | "https" | "bots" | "waf" | "canonical">> & {
  workersDev?: boolean | null;
  versionUrls?: boolean | null;
};

type Modal =
  | { kind: "ssl" }
  | { kind: "tls" }
  | { kind: "origin" }
  | { kind: "https"; enable: boolean }
  | { kind: "bots"; enable: boolean }
  | { kind: "waf"; enable: boolean }
  | { kind: "canonical"; enable: boolean }
  | { kind: "redirect"; rule?: HostRule };

const SSL_OPTIONS = [
  { value: "off", label: "Off" },
  { value: "flexible", label: "Flexible" },
  { value: "full", label: "Full" },
  { value: "strict", label: "Full (strict)" },
] as const;

export function hostnameOf(route: Route): string {
  return route.address.split("/")[0]?.trim().toLowerCase().replace(/\.$/, "") ?? route.address;
}

export function isWorkersDev(route: Route): boolean {
  const host = hostnameOf(route);
  return route.type === "workers.dev" || route.type === "Version URL" || host.endsWith(".workers.dev");
}

// Hostnames this Worker answers on: routes pointed at it, with any /* pattern stripped.
export function projectHostnames(routes: Route[], target: string): string[] {
  const hosts = new Set<string>();
  for (const route of routes) {
    if (route.target.trim() !== target.trim()) continue;
    const host = hostnameOf(route);
    if (host) hosts.add(host);
  }
  return [...hosts].sort();
}

const PHASE_LABELS: Record<string, string> = {
  Configuration: "Config rule",
  Origin: "Origin rule",
  Cache: "Cache rule",
  Redirect: "Redirect",
};

const PHASE_KEYS: Record<string, HostRulePhase> = {
  "config rule": "http_config_settings",
  configuration: "http_config_settings",
  "origin rule": "http_request_origin",
  origin: "http_request_origin",
  "cache rule": "http_request_cache_settings",
  cache: "http_request_cache_settings",
  redirect: "http_request_dynamic_redirect",
};

function phaseKeyOf(phase: string | undefined): HostRulePhase | null {
  if (!phase) return null;
  return PHASE_KEYS[phase.trim().toLowerCase()] ?? null;
}

// Scan is the listing source. Flarepunk's own canonical redirect is the Zone toggle, not a Rules row.
export function rulesForHost(rules: ZoneRules | null | undefined, host: string): HostRule[] | null {
  if (!rules || rules.reconnect) return null;
  return rules.rules
    .filter((rule) => !rule.flarepunk && scopeHasHost(rule.scope, host))
    .map((rule) => ({
      phase: PHASE_LABELS[rule.phase] ?? rule.phase,
      name: rule.name,
      summary: rule.summary,
      scope: rule.scope,
      decision: null,
      id: rule.id,
      rulesetId: rule.rulesetId,
      zoneId: rule.zoneId,
      enabled: rule.enabled !== false,
      expression: rule.expression,
    }));
}

function scopeHasHost(scope: string, host: string): boolean {
  const text = scope.trim().toLowerCase();
  if (!text) return true;
  // Zone-wide rows report a zone label instead of a host list.
  if (/matches this zone$/i.test(text)) return true;
  // A path-scoped row reports host/path, so a prefix match still counts as this host.
  return text.split(",").some((part) => {
    const token = part.trim();
    return token === host || token.startsWith(`${host}/`);
  });
}

export function accessForHost(zeroTrust: ZeroTrust | null | undefined, host: string): HostAccess[] | null {
  if (!zeroTrust || zeroTrust.reconnect) return null;
  return zeroTrust.apps
    .filter((app) => app.domain.toLowerCase().includes(host))
    .map((app) => ({ name: app.name, domain: app.domain, type: app.type, decision: null }));
}

// Shared rules can match hosts outside this project, so they are listed but never written.
export function ruleShared(rule: HostRule, projectHosts: string[]): boolean {
  return !lockedToHosts(rule.expression ?? "", projectHosts);
}

export function ruleWritable(rule: HostRule, projectHosts: string[]): boolean {
  if (ruleShared(rule, projectHosts)) return false;
  return Boolean(rule.id && rule.rulesetId && rule.zoneId);
}

function lockedToHosts(expression: string, projectHosts: string[]): boolean {
  const trimmed = expression.trim();
  if (!trimmed.startsWith("(")) return false;
  const end = closingParen(trimmed, 0);
  if (end < 0) return false;
  const rest = trimmed.slice(end + 1).trim();
  if (rest && !/^and\b/i.test(rest)) return false;
  const literals = lockHosts(trimmed.slice(1, end));
  if (!literals || literals.length === 0) return false;
  return literals.every((literal) => projectHosts.includes(literal));
}

function closingParen(input: string, start: number): number {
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

function lockHosts(group: string): string[] | null {
  let found = false;
  const literals: string[] = [];
  const rest = group.replace(/http\.host\s+(eq|in)\s+("(?:[^"\\]|\\.)*"|\{[^}]*\})/gi, (_all, _op: string, raw: string) => {
    found = true;
    literals.push(...raw.match(/"([^"]*)"/g)?.map((item) => item.slice(1, -1).toLowerCase()) ?? []);
    return " ";
  });
  // ne, contains, wildcard, matches, or any other http.host use is not a host lock.
  if (!found || /http\.host/i.test(rest)) return null;
  if (rest.replace(/\b(?:and|or|not)\b/gi, " ").replace(/[()\s]/g, "") !== "") return null;
  return literals;
}

export function zoneWarnings(route: Route, health?: HostHealth | null): string[] {
  if (isWorkersDev(route)) return [];
  const https = health?.https ?? (route.https === "On" || route.https === "Off" ? route.https : null);
  const ssl = health?.ssl ?? (route.ssl && route.ssl !== "Unavailable" ? route.ssl : null);
  const tls = health?.minTls ?? (route.minTls && route.minTls !== "Unavailable" ? route.minTls : null);
  const items: string[] = [];
  if (https === "Off") items.push("HTTP is allowed");
  if (tls === "1.0" || tls === "1.1") items.push(`min TLS is ${tls}`);
  if (ssl === "Flexible") items.push("SSL is Flexible");
  if (ssl === "Off") items.push("SSL is off");
  return items;
}

export function HostPane({
  pane,
  tab,
}: {
  pane: HostPaneContext;
  tab: HostTab;
}) {
  const route = pane.route;
  const host = hostnameOf(route);
  const zoneId = /^[a-f0-9]{32}$/i.test(route.zoneId) ? route.zoneId : "";
  const workersDev = isWorkersDev(route);
  const script = route.target.trim();
  const writesAllowed = pane.preview === false && pane.cloudOrigin !== "";
  const project = projectHostnames(pane.routes, route.target);
  const projectHosts = project.includes(host) ? project : [...project, host].sort();
  const projectKey = projectHosts.join(",");
  const [health, setHealth] = useState<HostHealth | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(pane.cloudOrigin ? "loading" : "ready");
  const [notice, setNotice] = useState("");
  const [tick, setTick] = useState(0);
  const [overlay, setOverlay] = useState<Overlay>({});
  const [toggleBusy, setToggleBusy] = useState("");
  const [modal, setModal] = useState<Modal | null>(null);
  const [busy, setBusy] = useState(false);
  const [modalNotice, setModalNotice] = useState("");
  const [analytics, setAnalytics] = useState<HostAnalytics | null>(null);
  const [analyticsStatus, setAnalyticsStatus] = useState<"idle" | "loading" | "ready">("idle");
  const hasHealth = useRef(false);
  hasHealth.current = health != null;

  useEffect(() => {
    setHealth(null);
    setOverlay({});
    setNotice("");
    setModal(null);
    setAnalytics(null);
    setAnalyticsStatus(zoneId && pane.cloudOrigin ? "loading" : "idle");
    setStatus(pane.cloudOrigin ? "loading" : "ready");
  }, [pane.cloudOrigin, host, zoneId, route.type]);

  useEffect(() => {
    if (!pane.cloudOrigin) {
      setHealth(null);
      setStatus("ready");
      return;
    }
    const controller = new AbortController();
    if (!hasHealth.current) setStatus("loading");
    setNotice("");
    void connectHostHealth(
      pane.cloudOrigin,
      { host, zoneId: zoneId || undefined, script: script || undefined, type: route.type, hosts: projectHosts },
      controller.signal,
    )
      .then((row) => {
        if (controller.signal.aborted) return;
        setHealth(row);
        setOverlay({});
        setStatus("ready");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
        if (hasHealth.current) {
          setStatus("ready");
          return;
        }
        setHealth(null);
        setStatus("error");
      });
    return () => controller.abort();
  }, [pane.cloudOrigin, host, zoneId, script, route.type, projectKey, tick]);

  useEffect(() => {
    if (!pane.cloudOrigin || !zoneId || workersDev) {
      setAnalytics(null);
      setAnalyticsStatus("idle");
      return;
    }
    const controller = new AbortController();
    setAnalyticsStatus((current) => (current === "ready" ? "ready" : "loading"));
    void connectHostAnalytics(pane.cloudOrigin, host, zoneId, controller.signal)
      .then((row) => {
        if (controller.signal.aborted) return;
        setAnalytics(row);
        setAnalyticsStatus("ready");
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setAnalytics({ dns: { total: null, bars: null }, http: { total: null, bars: null } });
        setAnalyticsStatus("ready");
      });
    return () => controller.abort();
  }, [pane.cloudOrigin, host, zoneId, workersDev, tick]);

  const loading = status === "loading" && !health;
  const live = health;
  const ssl = overlay.ssl ?? live?.ssl ?? missing(route.ssl);
  const minTls = overlay.minTls ?? live?.minTls ?? missing(route.minTls);
  const https = overlay.https ?? live?.https ?? onOff(route.https);
  const bots = overlay.bots ?? live?.bots ?? onOff(route.bots);
  const waf = overlay.waf ?? live?.waf ?? onOff(route.waf);
  const canonical = overlay.canonical ?? live?.canonical ?? null;
  const warnings = zoneWarnings(route, {
    ...(live ?? blankHealth(host, workersDev)),
    ssl,
    minTls,
    https,
  });
  // Scan is the source of truth for both lists. Health only fills in when scan is missing or stale.
  // A workers.dev host is not in a zone, so it has no zone rules.
  const rules = workersDev ? null : (rulesForHost(pane.rules, host) ?? live?.rules ?? null);
  const access = accessForHost(pane.zeroTrust, host) ?? live?.access ?? null;
  const workersEnabled = overlay.workersDev ?? live?.workersDev?.enabled ?? null;
  const versionUrls = overlay.versionUrls ?? live?.workersDev?.versionUrls ?? null;

  async function saveEdge(setting: "https" | "bot_fight" | "canonical" | "waf", next: boolean) {
    if (!writesAllowed || !zoneId || toggleBusy) return;
    const key = setting === "bot_fight" ? "bots" : setting;
    const previous = key === "https" ? https : key === "bots" ? bots : key === "waf" ? waf : canonical;
    setToggleBusy(setting);
    setModalNotice("");
    setNotice("");
    setOverlay((current) => ({ ...current, [key]: next ? "On" : "Off" }));
    try {
      await connectHostEdge(pane.cloudOrigin, host, zoneId, setting, next ? "on" : "off");
      setModal(null);
      pane.onRefresh?.();
    } catch (reason: unknown) {
      setOverlay((current) => ({ ...current, [key]: previous }));
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setToggleBusy("");
    }
  }

  async function saveSsl(value: (typeof SSL_OPTIONS)[number]["value"]) {
    if (!writesAllowed || !zoneId || busy) return;
    const previous = ssl;
    setBusy(true);
    setModalNotice("");
    setOverlay((current) => ({ ...current, ssl: SSL_OPTIONS.find((item) => item.value === value)?.label ?? value }));
    try {
      const result = await connectHostSsl(pane.cloudOrigin, host, zoneId, value);
      setOverlay((current) => ({ ...current, ssl: result.ssl ?? current.ssl }));
      setModal(null);
      pane.onRefresh?.();
    } catch (reason: unknown) {
      setOverlay((current) => ({ ...current, ssl: previous }));
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function saveTls(value: "1.0" | "1.1" | "1.2" | "1.3") {
    if (!writesAllowed || !zoneId || busy) return;
    const previous = minTls;
    setBusy(true);
    setModalNotice("");
    setOverlay((current) => ({ ...current, minTls: value }));
    try {
      const result = await connectHostMinTls(pane.cloudOrigin, host, zoneId, value);
      setOverlay((current) => ({ ...current, minTls: result.minTls ?? current.minTls }));
      setModal(null);
      pane.onRefresh?.();
    } catch (reason: unknown) {
      setOverlay((current) => ({ ...current, minTls: previous }));
      setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function saveSubdomain(action: "workers_dev" | "version_urls", next: boolean) {
    if (!writesAllowed || !script || toggleBusy) return;
    const previous = action === "workers_dev" ? workersEnabled : versionUrls;
    setToggleBusy(action);
    setNotice("");
    setOverlay((current) => (action === "workers_dev" ? { ...current, workersDev: next } : { ...current, versionUrls: next }));
    try {
      const result = await connectHostSubdomain(pane.cloudOrigin, host, script, action, next);
      setOverlay((current) => ({ ...current, workersDev: result.enabled, versionUrls: result.versionUrls }));
      pane.onRefresh?.();
    } catch (reason: unknown) {
      setOverlay((current) => (action === "workers_dev" ? { ...current, workersDev: previous } : { ...current, versionUrls: previous }));
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setToggleBusy("");
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-hidden" aria-busy={loading || undefined}>
        {tab === "overview" ? (
          <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[minmax(22rem,1fr)_minmax(13.5rem,16rem)_minmax(13.5rem,16rem)] lg:divide-x lg:divide-y-0">
            <Last24Hours analytics={analytics} loading={analyticsStatus === "loading" && analytics == null} />
            <SecurityColumn
              zoneName={workersDev ? null : health?.zone?.name || route.zoneName || null}
              zoneId={workersDev ? null : health?.zone?.id || zoneId || null}
              ssl={ssl}
              minTls={minTls}
              https={https}
              loading={loading}
              writesAllowed={writesAllowed && zoneId !== "" && !workersDev}
              preview={pane.preview}
              toggleBusy={toggleBusy}
              notice={notice}
              failed={status === "error"}
              onRetry={() => setTick((n) => n + 1)}
              onHttps={(next) => {
                setModalNotice("");
                setModal({ kind: "https", enable: next });
              }}
              onSsl={() => {
                setModalNotice("");
                setModal({ kind: "ssl" });
              }}
              onTls={() => {
                setModalNotice("");
                setModal({ kind: "tls" });
              }}
            />
            <ProtectionColumn
              bots={bots}
              waf={waf}
              access={access}
              loading={loading}
              writesAllowed={writesAllowed && zoneId !== "" && !workersDev}
              toggleBusy={toggleBusy}
              onBots={(next) => void saveEdge("bot_fight", next)}
              onWaf={(next) => void saveEdge("waf", next)}
            />
          </div>
        ) : null}
        {tab === "redirects" ? (
          <RedirectsTab
            canonical={canonical}
            canonicalDetail={live?.canonicalDetail ?? null}
            rules={(rules ?? []).filter((rule) => /redirect/i.test(rule.phase))}
            loading={loading}
            writesAllowed={writesAllowed && zoneId !== "" && !workersDev}
            preview={pane.preview}
            notice={notice}
            failed={status === "error"}
            onRetry={() => setTick((n) => n + 1)}
            onCanonical={(next) => {
              setModalNotice("");
              setModal({ kind: "canonical", enable: next });
            }}
            onAdd={() => {
              setModalNotice("");
              setModal({ kind: "redirect" });
            }}
            onEdit={(rule) => {
              setModalNotice("");
              setModal({ kind: "redirect", rule });
            }}
            onToggle={(rule) => {
              if (!rule.id || !rule.rulesetId) return;
              void connectHostRuleEnable(pane.cloudOrigin, {
                host,
                zoneId,
                script,
                hosts: projectHosts,
                id: rule.id,
                rulesetId: rule.rulesetId,
                enabled: rule.enabled === false,
              })
                .then(() => {
                  pane.onRefresh?.();
                  setTick((n) => n + 1);
                })
                .catch((reason: unknown) => setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed")));
            }}
            onDelete={(rule) => {
              if (!rule.id || !rule.rulesetId) return;
              void connectHostRuleDelete(pane.cloudOrigin, {
                host,
                zoneId,
                script,
                hosts: projectHosts,
                id: rule.id,
                rulesetId: rule.rulesetId,
              })
                .then(() => {
                  pane.onRefresh?.();
                  setTick((n) => n + 1);
                })
                .catch((reason: unknown) => setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed")));
            }}
          />
        ) : null}
        {tab === "rules" ? (
          <RulesTab
            host={host}
            rules={rules == null ? null : rules.filter((rule) => !/redirect/i.test(rule.phase))}
            access={access}
            hideAccess
            loading={loading}
            cloudOrigin={pane.cloudOrigin}
            zoneId={zoneId}
            zoneName={live?.zone?.name ?? route.zoneName ?? ""}
            script={script}
            projectHosts={projectHosts}
            writesAllowed={writesAllowed && zoneId !== ""}
            preview={pane.preview}
            onChanged={() => {
              pane.onRefresh?.();
              setTick((n) => n + 1);
            }}
          />
        ) : null}
      </div>
      {tab === "overview" && warnings.length > 0 ? (
        <div className="flex shrink-0 items-center gap-3 border-t border-hyper-warning/40 bg-[#2A2208] px-5 py-2">
          <span className="flex min-w-0 items-center gap-2 text-[12px] text-hyper-warning">
            <WarningIcon size={14} />
            <span className="truncate">
              {warnings.length} zone setting{warnings.length === 1 ? "" : "s"} need attention: {warnings.join(", ")}.
            </span>
          </span>
        </div>
      ) : null}
      {modal?.kind === "ssl" ? (
        <SslModal current={ssl} busy={busy} notice={modalNotice} onClose={() => setModal(null)} onSubmit={(value) => void saveSsl(value)} />
      ) : null}
      {modal?.kind === "tls" ? (
        <TlsModal current={minTls} busy={busy} notice={modalNotice} onClose={() => setModal(null)} onSubmit={(value) => void saveTls(value)} />
      ) : null}
      {modal?.kind === "origin" ? <OriginModal onClose={() => setModal(null)} /> : null}
      {modal?.kind === "https" ? (
        modal.enable ? (
          <ConfirmSetting
            title="Turn on Always HTTPS?"
            subtitle="Visitors who type http:// will be sent to https://. This is a zone setting, so it applies to every hostname on this zone."
            submitLabel="Turn on HTTPS"
            busy={busy || Boolean(toggleBusy)}
            notice={modalNotice}
            onClose={() => setModal(null)}
            onSubmit={() => void saveEdge("https", true)}
          />
        ) : (
          <AllowHttpDialog
            zoneName={live?.zone?.name ?? route.zoneName ?? host}
            busy={busy || Boolean(toggleBusy)}
            notice={modalNotice}
            onClose={() => setModal(null)}
            onSubmit={() => void saveEdge("https", false)}
          />
        )
      ) : null}
      {modal?.kind === "redirect" ? (
        <RedirectDialog
          zoneName={live?.zone?.name ?? route.zoneName ?? host}
          rule={modal.rule}
          busy={busy}
          notice={modalNotice}
          onClose={() => setModal(null)}
          onSubmit={(draft) => {
            if (busy) return;
            setBusy(true);
            setModalNotice("");
            const job = modal.rule?.id && modal.rule.rulesetId
              ? connectHostRuleUpdate(pane.cloudOrigin, {
                  host,
                  zoneId,
                  script,
                  hosts: projectHosts,
                  id: modal.rule.id,
                  rulesetId: modal.rule.rulesetId,
                  name: draft.name,
                  path: draft.path,
                  enabled: draft.enabled,
                  config: { redirectTo: draft.to },
                })
              : connectHostRuleCreate(pane.cloudOrigin, {
                  host,
                  zoneId,
                  script,
                  hosts: projectHosts,
                  phase: "http_request_dynamic_redirect",
                  name: draft.name,
                  path: draft.path,
                  config: { redirectTo: draft.to },
                });
            void job
              .then(() => {
                setModal(null);
                pane.onRefresh?.();
                setTick((n) => n + 1);
              })
              .catch((reason: unknown) => setModalNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed")))
              .finally(() => setBusy(false));
          }}
        />
      ) : null}
      {modal?.kind === "bots" ? (
        <ConfirmSetting
          title={modal.enable ? "Turn on Bot Fight Mode?" : "Turn off Bot Fight Mode?"}
          subtitle="Bot Fight Mode is a zone setting. It applies to every proxied hostname on this zone."
          submitLabel={modal.enable ? "Turn on" : "Turn off"}
          busy={busy || Boolean(toggleBusy)}
          notice={modalNotice}
          onClose={() => setModal(null)}
          onSubmit={() => void saveEdge("bot_fight", modal.enable)}
        />
      ) : null}
      {modal?.kind === "canonical" ? (
        <ConfirmSetting
          title={modal.enable ? "Set a canonical host?" : "Remove the canonical host redirect?"}
          subtitle="Flarepunk writes a Single Redirect on the zone so one hostname is canonical. Both names must have DNS."
          submitLabel={modal.enable ? "Create redirect" : "Remove redirect"}
          busy={busy || Boolean(toggleBusy)}
          notice={modalNotice}
          onClose={() => setModal(null)}
          onSubmit={() => void saveEdge("canonical", modal.enable)}
        />
      ) : null}
    </div>
  );
}

function ZoneOverview({
  route,
  host,
  health,
  ssl,
  minTls,
  https,
  loading,
  rules,
  access,
  routes,
  writesAllowed,
  onSsl,
  onCert,
  onZone,
}: {
  route: Route;
  host: string;
  health: HostHealth | null;
  ssl: string | null;
  minTls: string | null;
  https: "On" | "Off" | null;
  loading: boolean;
  rules: HostRule[] | null;
  access: HostAccess[] | null;
  routes: Route[];
  writesAllowed: boolean;
  onSsl: () => void;
  onCert: () => void;
  onZone: () => void;
}) {
  const zoneName = health?.zone?.name ?? (route.zoneName || null);
  const requestLine = https === "Off" ? "Visitor request · HTTP and HTTPS both answer" : https === "On" ? "Visitor request · HTTPS only" : "Visitor request · HTTPS not reported";
  const zoneLine = [ssl ? `${ssl} SSL` : null, minTls ? `min TLS ${minTls}` : null].filter(Boolean).join(" · ") || "Not reported by Cloudflare";
  // health.dns is already limited to this project's hosts; blast radius is health.neighbors.
  const dns = health?.dns;
  const record = dns?.find((item) => item.name === host) ?? dns?.[0] ?? null;
  const neighbors = health?.neighbors;
  const projectHosts = new Set(projectHostnames(routes, route.target));
  const extra = (neighbors ?? []).filter((item) => !projectHosts.has(item.name) && item.name !== zoneName);
  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[minmax(18rem,1.15fr)_minmax(16rem,1fr)_minmax(16rem,0.95fr)] lg:divide-x lg:divide-y-0">
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead title="Request path" />
        <ol className="flex min-h-0 flex-col">
          <PathStep icon={<GlobeIcon size={14} />} title={host} detail={loading ? null : requestLine} loading={loading} />
          <PathStep
            icon={<StackIcon size={14} />}
            title={zoneName ? `Zone ${zoneName}` : "Zone"}
            detail={loading ? null : zoneLine}
            loading={loading}
            warn={ssl === "Flexible" || minTls === "1.0" || minTls === "1.1"}
          />
          <PathStep
            icon={<ListNumbersIcon size={14} />}
            title={rules == null && !loading ? "Zone rules" : `${rules?.length ?? 0} zone rule${(rules?.length ?? 0) === 1 ? "" : "s"}`}
            detail={loading ? null : rules == null ? "Not reported by Cloudflare" : rulePhases(rules)}
            loading={loading}
          />
          <PathStep
            icon={<LockSimpleIcon size={14} />}
            title={access?.[0] ? `Access · ${access[0].name}` : "No Access app"}
            detail={loading ? null : access == null ? "Not reported by Cloudflare" : access[0] ? access[0].domain : "No Access app matches this host"}
            loading={loading}
            last={false}
          />
          <PathStep
            icon={<CodeIcon size={14} />}
            title={route.target || "Worker"}
            detail={loading ? null : health?.version ? `Worker · version ${health.version}` : "Worker"}
            loading={loading}
            last
          />
        </ol>
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead title="Domain" />
        <ul className="flex min-h-0 flex-col divide-y divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line">
          <FactRow label={route.type} value={`${host} → ${route.target || "—"}`} loading={loading} />
          <FactRow
            label="DNS record"
            hint={record ? `${record.type ?? "Record"} · ${record.content ?? route.target}` : "this hostname only"}
            value={dns == null && !loading ? "Not reported by Cloudflare" : record?.proxied === true ? "Proxied" : record?.proxied === false ? "DNS only" : "—"}
            tone={record?.proxied === true ? "info" : undefined}
            loading={loading}
          />
          <FactRow
            label="Certificate"
            hint={certificateHint(health?.certificate ?? null)}
            value={health?.certificate == null && !loading ? "Not reported by Cloudflare" : health?.certificate?.status ?? "—"}
            tone={health?.certificate?.status === "Active" ? "ok" : undefined}
            loading={loading}
          />
          <FactRow
            label="Custom certificate"
            value={health?.customCertificate == null && !loading ? "Not reported by Cloudflare" : health?.customCertificate ? "Uploaded" : "None"}
            loading={loading}
            trailing={
              writesAllowed ? (
                <KebabMenu
                  label="Certificate actions"
                  items={[
                    { label: "Change SSL mode…", onClick: onSsl },
                    { label: "Check origin certificate…", onClick: onCert },
                  ]}
                />
              ) : undefined
            }
          />
        </ul>
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead
          title="Shared zone"
          aside={
            loading ? (
              <Skeleton className="h-3 w-12" />
            ) : (
              <span className="flex items-center gap-1.5 text-[11px] text-hyper-success">
                <StatusDot className="bg-hyper-success" />
                {health?.zone?.status ?? (route.zone !== "Unavailable" ? route.zone : "—")}
              </span>
            )
          }
        />
        <div className="flex items-center gap-2">
          <StackIcon size={14} className="text-hyper-subtle" />
          <span className="font-mono text-[12px] text-hyper-ink">{zoneName ?? "—"}</span>
        </div>
        <p className="text-[12px] leading-snug text-hyper-subtle">
          {neighbors == null && !loading
            ? "Not reported by Cloudflare"
            : extra.length > 0
              ? `Zone writes also reach ${extra.length} hostname${extra.length === 1 ? "" : "s"} that this Worker doesn't serve.`
              : "No other hostnames reported on this zone."}
        </p>
        <ul className="flex min-h-0 flex-col overflow-y-auto text-[12px]">
          {loading
            ? [1, 2, 3].map((key) => (
                <li key={key} className="flex items-center justify-between py-1.5">
                  <Skeleton className="h-3 w-28" />
                  <Skeleton className="h-3 w-16" />
                </li>
              ))
            : (neighbors ?? [])
                .filter((item) => item.type !== "MX" || extra.some((row) => row.name === item.name))
                .slice(0, 8)
                .map((item) => {
                  const mine = projectHosts.has(item.name);
                  return (
                    <li key={item.name} className={`flex items-center justify-between gap-3 px-2 py-1.5 ${mine ? "bg-hyper-tint" : ""}`}>
                      <span className="truncate font-mono text-hyper-ink">{item.name}</span>
                      <span className={`shrink-0 text-[11px] ${mine ? "text-hyper-primary" : "text-hyper-muted"}`}>
                        {mine ? "this Worker" : neighborLabel(item)}
                      </span>
                    </li>
                  );
                })}
        </ul>
        {extra.length > 6 ? <p className="text-[11px] text-hyper-muted">+{extra.length - 6} more</p> : null}
        <button type="button" className="mt-auto self-start text-[12px] font-medium text-hyper-primary" onClick={onZone}>
          Review in Zone →
        </button>
      </div>
    </div>
  );
}

function WorkersOverview({
  route,
  host,
  health,
  loading,
  workersEnabled,
  versionUrls,
  writesAllowed,
  toggleBusy,
  preview,
  notice,
  failed,
  onRetry,
  onWorkersDev,
  onVersionUrls,
  access,
}: {
  route: Route;
  host: string;
  health: HostHealth | null;
  loading: boolean;
  workersEnabled: boolean | null;
  versionUrls: boolean | null;
  writesAllowed: boolean;
  toggleBusy: string;
  preview: boolean;
  notice: string;
  failed: boolean;
  onRetry: () => void;
  onWorkersDev: (next: boolean) => void;
  onVersionUrls: (next: boolean) => void;
  access: HostAccess[] | null;
}) {
  const sub = health?.workersDev?.subdomain ?? host.split(".").slice(-3, -2)[0] ?? null;
  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[minmax(16rem,1fr)_minmax(14rem,0.9fr)_minmax(16rem,1fr)_minmax(14rem,0.85fr)] lg:divide-x lg:divide-y-0">
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead title="Request path" />
        <ol className="flex min-h-0 flex-col">
          <PathStep icon={<GlobeIcon size={14} />} title={host} detail="Visitor request · HTTPS by Cloudflare" loading={loading} />
          <PathStep icon={<ShieldCheckIcon size={14} />} title="Browser Integrity Check" detail="" loading={loading} />
          <PathStep
            icon={<LockSimpleIcon size={14} />}
            title={access?.[0] ? `Access · ${access[0].name}` : "No Access app"}
            detail={access == null && !loading ? "Not reported by Cloudflare" : "Preview gate only covers Version URLs"}
            loading={loading}
          />
          <PathStep icon={<CodeIcon size={14} />} title={route.target || "Worker"} detail={health?.version ? `Worker · version ${health.version}` : "Worker"} loading={loading} last />
        </ol>
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead
          title="Address"
          aside={
            loading ? (
              <Skeleton className="h-3 w-12" />
            ) : workersEnabled == null ? null : (
              <span className="text-[11px] text-hyper-success">{workersEnabled ? "Enabled" : "Off"}</span>
            )
          }
        />
        <FactLine label="Subdomain" value={sub ?? "—"} loading={loading} />
        <FactLine label="TLS" value="Cloudflare-managed" loading={loading} />
        <SectionHead
          title="Version URLs"
          aside={
            loading ? (
              <Skeleton className="h-3 w-12" />
            ) : versionUrls == null ? null : (
              <span className="text-[11px] text-hyper-success">{versionUrls ? "Enabled" : "Off"}</span>
            )
          }
        />
        <FactLine label="Pattern" value={health?.workersDev?.versionPattern ?? "—"} loading={loading} />
        <FactLine label="Access" value="Preview gate" loading={loading} />
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead title="Zone" />
        <div className="flex flex-col gap-3 outline outline-1 -outline-offset-1 outline-hyper-line px-4 py-4">
          <div className="flex items-center gap-2 text-hyper-subtle">
            <StackIcon size={16} />
            <span className="text-[13px] font-semibold text-hyper-ink">This host isn't in a zone you own</span>
          </div>
        </div>
      </div>
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4">
        <SectionHead title="Settings" />
        {notice ? (
          <p className="text-[11px] text-hyper-danger">
            {notice}
            {failed ? (
              <>
                {" "}
                <button type="button" className="font-medium text-hyper-primary" onClick={onRetry}>
                  Retry
                </button>
              </>
            ) : null}
          </p>
        ) : null}
        {preview ? <p className="text-[11px] leading-snug text-hyper-warning">Settings are read-only in preview.</p> : null}
        <ul className="flex flex-col divide-y divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line">
          <ToggleRow
            label="workers.dev route"
            hint={host}
            on={workersEnabled}
            loading={loading}
            disabled={!writesAllowed || workersEnabled == null}
            busy={toggleBusy === "workers_dev"}
            onToggle={onWorkersDev}
          />
          <ToggleRow
            label="Version URLs"
            on={versionUrls}
            loading={loading}
            disabled={!writesAllowed || versionUrls == null}
            busy={toggleBusy === "version_urls"}
            onToggle={onVersionUrls}
          />
        </ul>
      </div>
    </div>
  );
}

function ZoneTab({
  route,
  host,
  health,
  ssl,
  minTls,
  https,
  bots,
  waf,
  canonical,
  loading,
  routes,
  writesAllowed,
  preview,
  toggleBusy,
  notice,
  failed,
  onRetry,
  onHttps,
  onCanonical,
  onBots,
  onWaf,
  onSsl,
  onTls,
  onCert,
}: {
  route: Route;
  host: string;
  health: HostHealth | null;
  ssl: string | null;
  minTls: string | null;
  https: "On" | "Off" | null;
  bots: "On" | "Off" | null;
  waf: "On" | "Off" | null;
  canonical: "On" | "Off" | null;
  loading: boolean;
  routes: Route[];
  writesAllowed: boolean;
  preview: boolean;
  toggleBusy: string;
  notice: string;
  failed: boolean;
  onRetry: () => void;
  onHttps: (next: boolean) => void;
  onCanonical: (next: boolean) => void;
  onBots: (next: boolean) => void;
  onWaf: (next: boolean) => void;
  onSsl: () => void;
  onTls: () => void;
  onCert: () => void;
}) {
  const zoneName = health?.zone?.name ?? route.zoneName ?? "—";
  const projectHosts = new Set(projectHostnames(routes, route.target));
  // health.dns only carries records for this project's hosts, so the count is project-scoped.
  const dns = health?.dns;
  const proxied = (dns ?? []).filter((item) => item.proxied === true).length;
  return (
    <div className="grid h-full grid-cols-1 divide-y divide-hyper-line overflow-x-auto overflow-y-hidden lg:grid-cols-[16.5rem_minmax(0,1fr)] lg:divide-x lg:divide-y-0">
      <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto px-5 py-4">
        <SectionHead
          title="Zone"
          aside={
            loading ? (
              <Skeleton className="h-3 w-12" />
            ) : (
              <span className="flex items-center gap-1.5 text-[11px] text-hyper-success">
                <StatusDot className="bg-hyper-success" />
                {health?.zone?.status ?? route.zone}
              </span>
            )
          }
        />
        <p className="font-mono text-[18px] font-semibold text-hyper-ink">{zoneName}</p>
        <div className="border-l-2 border-hyper-warning bg-[#2A2208] px-3 py-2.5 text-[12px] leading-snug text-hyper-warning">
          These writes apply to every hostname on this zone, including ones this Worker doesn't use.
        </div>
        <SectionHead title="Blast radius" />
        <ul className="flex min-h-0 flex-col overflow-y-auto">
          {loading
            ? [1, 2, 3].map((key) => (
                <li key={key} className="flex items-center justify-between py-1.5">
                  <Skeleton className="h-3 w-28" />
                  <Skeleton className="h-3 w-16" />
                </li>
              ))
            : (health?.neighbors ?? []).slice(0, 12).map((item) => {
                const mine = projectHosts.has(item.name) || item.name === host;
                return (
                  <li key={item.name} className={`flex items-center justify-between gap-3 px-2 py-1.5 ${mine ? "bg-hyper-tint" : ""}`}>
                    <span className="truncate font-mono text-[12px] text-hyper-ink">{item.name}</span>
                    <span className={`shrink-0 text-[11px] ${mine ? "text-hyper-primary" : "text-hyper-muted"}`}>
                      {mine ? "this Worker" : neighborLabel(item)}
                    </span>
                  </li>
                );
              })}
          {health?.neighbors == null && !loading ? <li className="text-[12px] text-hyper-subtle">Not reported by Cloudflare</li> : null}
        </ul>
      </div>
      <div className="flex h-full min-h-0 flex-col overflow-hidden">
        {notice ? (
          <p className="px-5 pt-3 text-[11px] text-hyper-danger">
            {notice}{" "}
            {failed ? (
              <button type="button" className="font-medium text-hyper-primary" onClick={onRetry}>
                Retry
              </button>
            ) : null}
          </p>
        ) : null}
        {preview ? <p className="px-5 pt-3 text-[11px] text-hyper-warning">Settings are read-only in preview.</p> : null}
        <div className="grid grid-cols-[minmax(9rem,1.1fr)_minmax(7rem,0.8fr)_minmax(12rem,1.4fr)_5.5rem] items-center gap-3 px-5 pb-1.5 pt-3 text-[10px] tracking-[0.08em] text-hyper-muted uppercase">
          <span>Setting</span>
          <span>Writes to</span>
          <span>Now</span>
          <span className="text-right">Recommended</span>
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto divide-y divide-hyper-line border-t border-hyper-line">
          <SettingLine
            label="This project's DNS"
            writes="Project hosts only"
            value={dns == null && !loading ? "Not reported by Cloudflare" : `${proxied} record${proxied === 1 ? "" : "s"} proxied`}
            tone={proxied > 0 ? "ok" : "muted"}
            loading={loading}
            toggle={dns != null && proxied > 0}
            disabled
          />
          <SettingLine
            label="HTTPS"
            writes="always_use_https"
            value={https == null ? "Not reported by Cloudflare" : https === "Off" ? "Off · HTTP still answers" : "On"}
            tone={https === "Off" ? "warn" : https === "On" ? "ok" : "muted"}
            loading={loading}
            toggle={https === "On"}
            disabled={!writesAllowed || https == null}
            busy={toggleBusy === "https"}
            onToggle={onHttps}
          />
          <SettingLine
            label="Canonical host"
            writes="Redirect rule"
            value={canonical == null ? "Not reported by Cloudflare" : canonical === "On" ? health?.canonicalDetail || "On" : "None · both names serve the Worker"}
            tone={canonical === "On" ? "ok" : "muted"}
            loading={loading}
            toggle={canonical === "On"}
            disabled={!writesAllowed || canonical == null}
            busy={toggleBusy === "canonical"}
            onToggle={onCanonical}
          />
          <SettingLine
            label="SSL mode"
            writes="Zone SSL"
            value={ssl == null ? "Not reported by Cloudflare" : ssl === "Flexible" ? "Flexible · origin leg unencrypted" : ssl}
            tone={ssl === "Flexible" || ssl === "Off" ? "warn" : ssl ? "ok" : "muted"}
            loading={loading}
            trailing={
              writesAllowed ? (
                <KebabMenu
                  label="SSL actions"
                  items={[
                    { label: "Change SSL mode…", onClick: onSsl },
                    { label: "Check origin certificate…", onClick: onCert },
                  ]}
                />
              ) : undefined
            }
          />
          <SettingLine
            label="Min TLS"
            writes="Zone"
            value={minTls ?? "Not reported by Cloudflare"}
            tone={minTls === "1.0" || minTls === "1.1" ? "warn" : minTls ? "ok" : "muted"}
            loading={loading}
            trailing={
              writesAllowed ? (
                <KebabMenu label="TLS actions" items={[{ label: "Change min TLS…", onClick: onTls }]} />
              ) : undefined
            }
          />
          <SettingLine
            label="Bot protection"
            writes="Bot Fight Mode"
            value={bots == null ? "Not reported by Cloudflare" : bots}
            tone={bots === "On" ? "ok" : "muted"}
            loading={loading}
            toggle={bots === "On"}
            disabled={!writesAllowed || bots == null}
            busy={toggleBusy === "bot_fight"}
            onToggle={onBots}
          />
          <SettingLine
            label="WAF"
            writes="Managed ruleset"
            value={waf == null ? "Not reported by Cloudflare" : waf}
            tone={waf === "On" ? "ok" : "muted"}
            loading={loading}
            toggle={waf === "On"}
            disabled={!writesAllowed || waf == null}
            busy={toggleBusy === "waf"}
            onToggle={onWaf}
          />
        </ul>
      </div>
    </div>
  );
}

const RULE_COLUMNS = "grid-cols-[2rem_7.5rem_minmax(12rem,1.4fr)_minmax(9rem,1fr)_minmax(9rem,1fr)_1.75rem]";

type RuleModal = { kind: "add" } | { kind: "edit"; rule: HostRule } | { kind: "delete"; rule: HostRule };

type RuleDraft = {
  name: string;
  hosts: string[];
  path: string;
  enabled: boolean;
  phase: HostRulePhase;
  config: HostRuleConfig;
};

function RulesTab({
  host,
  rules,
  access,
  loading,
  cloudOrigin,
  zoneId,
  zoneName,
  script,
  projectHosts,
  writesAllowed,
  preview,
  hideAccess,
  onChanged,
}: {
  host: string;
  rules: HostRule[] | null;
  access: HostAccess[] | null;
  hideAccess?: boolean;
  loading: boolean;
  cloudOrigin: string;
  zoneId: string;
  zoneName: string;
  script: string;
  projectHosts: string[];
  writesAllowed: boolean;
  preview: boolean;
  onChanged: () => void;
}) {
  const [modal, setModal] = useState<RuleModal | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const rulesUrl = `https://dash.cloudflare.com/?to=/:account/${encodeURIComponent(zoneName || host)}/rules`;

  function open(next: RuleModal) {
    setNotice("");
    setModal(next);
  }

  function openInCloudflare() {
    window.open(rulesUrl, "_blank", "noreferrer");
  }

  async function write(job: () => Promise<unknown>, close: boolean) {
    if (busy) return;
    setBusy(true);
    setNotice("");
    try {
      await job();
      if (close) setModal(null);
      onChanged();
    } catch (reason: unknown) {
      setNotice(errorCopy(reason instanceof Error ? reason.message : "request_failed"));
    } finally {
      setBusy(false);
    }
  }

  function create(draft: RuleDraft) {
    void write(
      () =>
        connectHostRuleCreate(cloudOrigin, {
          host,
          zoneId,
          script,
          hosts: projectHosts,
          phase: draft.phase,
          name: draft.name,
          path: draft.path || undefined,
          config: draft.config,
        }),
      true,
    );
  }

  function update(rule: HostRule, draft: RuleDraft) {
    void write(
      () =>
        connectHostRuleUpdate(cloudOrigin, {
          host,
          zoneId,
          script,
          hosts: projectHosts,
          id: rule.id ?? "",
          rulesetId: rule.rulesetId ?? "",
          name: draft.name,
          path: draft.path || undefined,
          enabled: draft.enabled,
          config: draft.config,
        }),
      true,
    );
  }

  function toggle(rule: HostRule) {
    void write(
      () =>
        connectHostRuleEnable(cloudOrigin, {
          host,
          zoneId,
          script,
          hosts: projectHosts,
          id: rule.id ?? "",
          rulesetId: rule.rulesetId ?? "",
          enabled: rule.enabled === false,
        }),
      false,
    );
  }

  function remove(rule: HostRule) {
    void write(
      () =>
        connectHostRuleDelete(cloudOrigin, {
          host,
          zoneId,
          script,
          hosts: projectHosts,
          id: rule.id ?? "",
          rulesetId: rule.rulesetId ?? "",
        }),
      true,
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-hyper-line px-5 py-2">
        <span className="text-[10px] font-semibold tracking-[0.08em] text-hyper-muted uppercase">
          Zone rules · {rules == null ? "—" : rules.length}
        </span>
        {writesAllowed ? (
          <button type="button" className="fp-btn fp-btn-primary fp-btn-sm" onClick={() => open({ kind: "add" })}>
            Add rule
          </button>
        ) : null}
      </div>
      {notice && !modal ? <p className="px-5 pt-2 text-[11px] text-hyper-danger">{notice}</p> : null}
      {preview ? <p className="px-5 pt-2 text-[11px] text-hyper-warning">Rules are read-only in preview.</p> : null}
      <div className={`grid ${RULE_COLUMNS} items-center gap-3 px-5 pb-1.5 pt-3 text-[10px] tracking-[0.08em] text-hyper-muted uppercase`}>
        <span>#</span>
        <span>Type</span>
        <span>Rule</span>
        <span>Matches</span>
        <span>Decision</span>
        <span />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {loading ? (
          [1, 2, 3].map((key) => (
            <div key={key} className={`grid ${RULE_COLUMNS} items-center gap-3 border-t border-hyper-line px-5 py-3`}>
              <Skeleton className="h-3 w-4" />
              <Skeleton className="h-4 w-16" />
              <Skeleton className="h-3 w-40" />
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-3 w-20" />
            </div>
          ))
        ) : rules == null ? (
          <p className="border-t border-hyper-line px-5 py-3 text-[12px] text-hyper-subtle">Not reported by Cloudflare</p>
        ) : rules.length === 0 ? (
          <p className="border-t border-hyper-line px-5 py-3 text-[12px] text-hyper-subtle">No rules on these hosts.</p>
        ) : (
          rules.map((rule, index) => {
            const shared = ruleShared(rule, projectHosts);
            const owned = writesAllowed && ruleWritable(rule, projectHosts);
            return (
              <div key={`${rule.phase}-${rule.name}-${index}`} className={`grid ${RULE_COLUMNS} items-center gap-3 border-t border-hyper-line px-5 py-3`}>
                <span className="text-[12px] text-hyper-muted">{index + 1}</span>
                <span className="w-fit bg-hyper-tint px-1.5 py-0.5 text-[11px] font-medium text-hyper-subtle">{rule.phase}</span>
                <span className="min-w-0">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[13px] text-hyper-ink">{rule.name}</span>
                    {rule.enabled === false ? (
                      <span className="shrink-0 bg-hyper-tint px-1.5 py-0.5 text-[10px] font-medium text-hyper-warning">Disabled</span>
                    ) : null}
                    {shared ? (
                      <span className="shrink-0 bg-hyper-tint px-1.5 py-0.5 text-[10px] font-medium text-hyper-muted">Shared · zone</span>
                    ) : owned ? null : (
                      <span className="shrink-0 bg-hyper-tint px-1.5 py-0.5 text-[10px] font-medium text-hyper-muted">Read only</span>
                    )}
                  </span>
                  <span className="block truncate text-[11px] text-hyper-muted">{rule.summary}</span>
                </span>
                <span className="truncate font-mono text-[12px] text-hyper-ink">{rule.scope || host}</span>
                <span className="flex items-center gap-1.5 truncate text-[12px] text-hyper-subtle">
                  <StatusDot className={rule.enabled === false ? "bg-hyper-muted" : "bg-hyper-success"} />
                  {rule.decision ?? "—"}
                </span>
                <span className="flex justify-end">
                  {owned ? (
                    <KebabMenu
                      label="Rule actions"
                      items={[
                        { label: "Edit rule…", onClick: () => open({ kind: "edit", rule }) },
                        { label: rule.enabled === false ? "Enable rule" : "Disable rule", onClick: () => toggle(rule) },
                        { label: "Delete rule…", danger: true, onClick: () => open({ kind: "delete", rule }) },
                      ]}
                    />
                  ) : (
                    <KebabMenu label="Rule actions" items={[{ label: "Open in Cloudflare", onClick: openInCloudflare }]} />
                  )}
                </span>
              </div>
            );
          })
        )}
        {hideAccess ? null : <GroupHead label={`Access · ${access == null ? "—" : access.length}`} />}
        {hideAccess ? null : loading ? (
          <div className={`grid ${RULE_COLUMNS} items-center gap-3 border-t border-hyper-line px-5 py-3`}>
            <Skeleton className="h-3 w-4" />
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-3 w-32" />
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-3 w-20" />
          </div>
        ) : access == null ? (
          <p className="border-t border-hyper-line px-5 py-3 text-[12px] text-hyper-subtle">Not reported by Cloudflare</p>
        ) : access.length === 0 ? (
          <p className="border-t border-hyper-line px-5 py-3 text-[12px] text-hyper-subtle">No Access app matches this host.</p>
        ) : (
          access.map((app) => (
            <div key={app.name} className={`grid ${RULE_COLUMNS} items-center gap-3 border-t border-hyper-line px-5 py-3`}>
              <span className="text-[12px] text-hyper-muted">A</span>
              <span className="flex w-fit items-center gap-1 bg-hyper-tint px-1.5 py-0.5 text-[11px] font-medium text-hyper-info">
                <LockSimpleIcon size={11} />
                Access
              </span>
              <span className="min-w-0">
                <span className="block truncate text-[13px] text-hyper-ink">{app.name}</span>
                <span className="block truncate text-[11px] text-hyper-muted">{app.type ? `Self-hosted · ${app.type}` : "Access application"}</span>
              </span>
              <span className="truncate font-mono text-[12px] text-hyper-ink">{app.domain}</span>
              <span className="flex items-center gap-1.5 truncate text-[12px] text-hyper-info">
                <StatusDot className="bg-hyper-info" />
                {app.decision ?? "Access policy"}
              </span>
              <span />
            </div>
          ))
        )}
      </div>
      {modal?.kind === "add" ? (
        <RuleDialog
          mode="add"
          projectHosts={projectHosts}
          busy={busy}
          notice={notice}
          onClose={() => setModal(null)}
          onSubmit={create}
        />
      ) : null}
      {modal?.kind === "edit" ? (
        <RuleDialog
          mode="edit"
          rule={modal.rule}
          projectHosts={projectHosts}
          busy={busy}
          notice={notice}
          onClose={() => setModal(null)}
          onSubmit={(draft) => update(modal.rule, draft)}
        />
      ) : null}
      {modal?.kind === "delete" ? (
        <FormDialog
          title="Delete rule?"
          subtitle={`“${modal.rule.name}” stops running on ${projectHosts.join(", ")}. Deleting it in Cloudflare cannot be undone here.`}
          busy={busy}
          submitLabel="Delete rule"
          notice={notice}
          onClose={() => setModal(null)}
          onSubmit={() => remove(modal.rule)}
        >
          <p className="text-[12px] leading-snug text-hyper-subtle">
            Delete removes the rule from this zone's {modal.rule.phase.toLowerCase()}. Disable keeps the rule and its expression for later.
          </p>
        </FormDialog>
      ) : null}
    </div>
  );
}

const RULE_PHASES: { value: HostRulePhase; label: string }[] = [
  { value: "http_config_settings", label: "Config rule" },
  { value: "http_request_origin", label: "Origin rule" },
  { value: "http_request_cache_settings", label: "Cache rule" },
  { value: "http_request_dynamic_redirect", label: "Redirect" },
];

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

function RuleDialog({
  mode,
  rule,
  projectHosts,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  mode: "add" | "edit";
  rule?: HostRule;
  projectHosts: string[];
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (draft: RuleDraft) => void;
}) {
  const editing = mode === "edit";
  const [name, setName] = useState(rule?.name ?? "");
  const [selected, setSelected] = useState<string[]>(() => {
    const scoped = (rule?.scope ?? "")
      .toLowerCase()
      .split(",")
      .map((item) => item.trim())
      .filter((item) => projectHosts.includes(item));
    return scoped.length > 0 ? scoped : projectHosts;
  });
  const [path, setPath] = useState("");
  const [enabled, setEnabled] = useState(rule ? rule.enabled !== false : true);
  const [phase, setPhase] = useState<HostRulePhase>(phaseKeyOf(rule?.phase) ?? "http_config_settings");
  const [configKey, setConfigKey] = useState<string>("ssl");
  const [configValue, setConfigValue] = useState("");
  const [originHost, setOriginHost] = useState("");
  const [cacheTtl, setCacheTtl] = useState("");
  const [redirectTo, setRedirectTo] = useState("");

  function draft(): RuleDraft {
    const config: HostRuleConfig = {};
    if (phase === "http_config_settings" && configValue.trim()) {
      config.key = configKey;
      config.value = configValue.trim();
    }
    if (phase === "http_request_origin" && originHost.trim()) config.originHost = originHost.trim();
    if (phase === "http_request_cache_settings" && cacheTtl.trim()) config.cacheTtl = Number(cacheTtl.trim());
    if (phase === "http_request_dynamic_redirect" && redirectTo.trim()) config.redirectTo = redirectTo.trim();
    return { name: name.trim(), hosts: selected, path: path.trim(), enabled, phase, config };
  }

  const filled = editing
    ? true
    : phase === "http_config_settings"
      ? configValue.trim() !== ""
      : phase === "http_request_origin"
        ? originHost.trim() !== ""
        : phase === "http_request_cache_settings"
          ? cacheTtl.trim() !== ""
          : redirectTo.trim() !== "";
  const submitDisabled = name.trim() === "" || selected.length === 0 || !filled;

  return (
    <FormDialog
      title={editing ? "Edit rule" : "Add a rule"}
      subtitle={
        editing
          ? "The host lock always stays on this project's hosts. Blank fields keep their current value."
          : "New rules are locked to this project's hosts, so they never become zone-wide."
      }
      busy={busy}
      submitLabel={editing ? "Save" : "Create rule"}
      submitDisabled={submitDisabled}
      notice={notice}
      onClose={onClose}
      onSubmit={() => onSubmit(draft())}
    >
      <label className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-hyper-ink">Name</span>
        <input
          className="h-[34px] w-full bg-hyper-canvas px-2.5 text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring"
          value={name}
          maxLength={120}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-hyper-ink">Path</span>
        <input
          className="h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring"
          placeholder={editing ? "/path or * pattern · blank keeps the current match" : "/path or * pattern · blank matches every path"}
          value={path}
          onChange={(event) => setPath(event.target.value)}
        />
      </label>
      {editing ? (
        <div className="flex items-center justify-between gap-3">
          <span className="text-[12px] font-medium text-hyper-ink">Phase</span>
          <span className="bg-hyper-tint px-1.5 py-0.5 text-[11px] font-medium text-hyper-subtle">{rule?.phase ?? "Rule"}</span>
        </div>
      ) : (
        <SelectField label="Phase" value={phase} onChange={(next) => setPhase(next as HostRulePhase)}>
          {RULE_PHASES.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </SelectField>
      )}
      <div className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-hyper-ink">Hosts</span>
        <span className="text-[11px] text-hyper-muted">Only this project's hosts. The lock is always written.</span>
        <div className="flex flex-col divide-y divide-hyper-line outline outline-1 -outline-offset-1 outline-hyper-line">
          {projectHosts.map((item) => (
            <label key={item} className="flex items-center gap-2 px-2.5 py-2 text-[12px] text-hyper-ink">
              <input
                type="checkbox"
                checked={selected.includes(item)}
                onChange={(event) =>
                  setSelected((current) => (event.target.checked ? [...current, item] : current.filter((host) => host !== item)))
                }
              />
              <span className="truncate font-mono">{item}</span>
            </label>
          ))}
        </div>
      </div>
      {phase === "http_config_settings" ? (
        <div className="grid grid-cols-2 gap-3">
          <SelectField label="Setting" value={configKey} onChange={setConfigKey}>
            {CONFIG_KEYS.map((key) => (
              <option key={key} value={key}>
                {key}
              </option>
            ))}
          </SelectField>
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-hyper-ink">Value</span>
            <input
              className="h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring"
              placeholder={editing ? "blank keeps the current value" : "full · on · high"}
              value={configValue}
              onChange={(event) => setConfigValue(event.target.value)}
            />
          </label>
        </div>
      ) : null}
      {phase === "http_request_origin" ? (
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-hyper-ink">Origin host</span>
          <input
            className="h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring"
            placeholder={editing ? "blank keeps the current origin" : "origin.example.com"}
            value={originHost}
            onChange={(event) => setOriginHost(event.target.value)}
          />
        </label>
      ) : null}
      {phase === "http_request_cache_settings" ? (
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-hyper-ink">Edge TTL (seconds)</span>
          <input
            className="h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring"
            inputMode="numeric"
            placeholder={editing ? "blank keeps the current TTL" : "60"}
            value={cacheTtl}
            onChange={(event) => setCacheTtl(event.target.value)}
          />
        </label>
      ) : null}
      {phase === "http_request_dynamic_redirect" ? (
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-hyper-ink">Redirect to</span>
          <input
            className="h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring"
            placeholder={editing ? "blank keeps the current target" : "https://example.com/new"}
            value={redirectTo}
            onChange={(event) => setRedirectTo(event.target.value)}
          />
        </label>
      ) : null}
      {editing ? (
        <label className="flex items-center justify-between gap-3">
          <span className="text-[12px] font-medium text-hyper-ink">Enabled</span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="Rule enabled"
            className="defaults-switch"
            onClick={() => setEnabled((current) => !current)}
          />
        </label>
      ) : null}
    </FormDialog>
  );
}

function PathStep({
  icon,
  title,
  detail,
  loading,
  warn,
  last,
}: {
  icon: ReactNode;
  title: string;
  detail: string | null;
  loading?: boolean;
  warn?: boolean;
  last?: boolean;
}) {
  return (
    <li className="flex gap-3">
      <span className="flex w-5 shrink-0 flex-col items-center">
        <span className={`flex size-5 items-center justify-center ${warn ? "text-hyper-warning" : "text-hyper-primary"}`}>{icon}</span>
        {last ? null : <span className="mt-1 w-px flex-1 bg-hyper-line" />}
      </span>
      <span className={`min-w-0 pb-4 ${last ? "pb-0" : ""}`}>
        <span className="block truncate text-[13px] font-medium text-hyper-ink">{title}</span>
        {loading ? <Skeleton className="mt-1 h-3 w-40" /> : detail === "" ? null : <span className="block text-[12px] leading-snug text-hyper-subtle">{detail ?? "—"}</span>}
      </span>
    </li>
  );
}

function FactRow({
  label,
  hint,
  value,
  tone,
  loading,
  trailing,
}: {
  label: string;
  hint?: string;
  value: string;
  tone?: "ok" | "info";
  loading?: boolean;
  trailing?: ReactNode;
}) {
  return (
    <li className="flex min-h-[46px] items-center justify-between gap-3 px-3 py-2">
      <span className="min-w-0">
        <span className="block text-[12px] text-hyper-subtle">{label}</span>
        {hint ? <span className="block truncate text-[11px] text-hyper-muted">{hint}</span> : null}
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {loading ? (
          <Skeleton className="h-3 w-16" />
        ) : (
          <span className={`flex items-center gap-1.5 text-[12px] ${tone === "ok" ? "text-hyper-success" : tone === "info" ? "text-hyper-info" : "text-hyper-ink"}`}>
            {tone ? <StatusDot className={tone === "ok" ? "bg-hyper-success" : "bg-hyper-info"} /> : null}
            {value}
          </span>
        )}
        {trailing}
      </span>
    </li>
  );
}

function FactLine({ label, value, loading }: { label: string; value: string; loading?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3 text-[12px]">
      <span className="text-hyper-subtle">{label}</span>
      {loading ? <Skeleton className="h-3 w-20" /> : <span className="font-mono text-hyper-ink">{value}</span>}
    </div>
  );
}

function ToggleRow({
  label,
  hint,
  on,
  loading,
  disabled,
  busy,
  onToggle,
}: {
  label: string;
  hint?: string;
  on: boolean | null;
  loading?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    <li className="flex min-h-[52px] items-center justify-between gap-3 px-3 py-2">
      <span className="min-w-0">
        <span className="block text-[13px] font-medium text-hyper-ink">{label}</span>
        {hint ? <span className="block truncate text-[11px] text-hyper-muted">{hint}</span> : null}
      </span>
      {loading ? (
        <Skeleton className="h-4 w-8" />
      ) : on == null ? (
        <span className="text-[11px] text-hyper-muted">—</span>
      ) : (
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label={label}
          disabled={disabled || busy}
          className="defaults-switch"
          onClick={() => onToggle(!on)}
        />
      )}
    </li>
  );
}

function SettingLine({
  label,
  writes,
  value,
  tone,
  loading,
  toggle,
  disabled,
  busy,
  onToggle,
  trailing,
}: {
  label: string;
  writes: string;
  value: string;
  tone: "ok" | "warn" | "muted";
  loading?: boolean;
  toggle?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onToggle?: (next: boolean) => void;
  trailing?: ReactNode;
}) {
  return (
    <li className="grid grid-cols-[minmax(9rem,1.1fr)_minmax(7rem,0.8fr)_minmax(12rem,1.4fr)_5.5rem] items-center gap-3 px-5 py-3">
      <span className="text-[13px] font-medium text-hyper-ink">{label}</span>
      <span className="truncate text-[12px] text-hyper-muted">{writes}</span>
      {loading ? (
        <Skeleton className="h-3 w-40" />
      ) : (
        <span className="flex min-w-0 items-center gap-1.5 text-[12px] text-hyper-ink">
          <StatusDot className={tone === "ok" ? "bg-hyper-success" : tone === "warn" ? "bg-hyper-warning" : "bg-hyper-muted"} />
          <span className="truncate">{value}</span>
        </span>
      )}
      <span className="flex justify-end">
        {trailing}
        {onToggle || toggle != null ? (
          loading ? (
            <Skeleton className="h-4 w-8" />
          ) : (
            <button
              type="button"
              role="switch"
              aria-checked={toggle === true}
              aria-label={label}
              disabled={disabled || busy || !onToggle}
              className="defaults-switch"
              onClick={() => onToggle?.(!(toggle === true))}
            />
          )
        ) : null}
      </span>
    </li>
  );
}

function GroupHead({ label }: { label: string }) {
  return <div className="border-t border-hyper-line px-5 py-2 text-[10px] font-semibold tracking-[0.08em] text-hyper-muted uppercase">{label}</div>;
}

function Last24Hours({
  analytics,
  loading,
}: {
  analytics: HostAnalytics | null;
  loading: boolean;
}) {
  const dns = analytics?.dns ?? null;
  const http = analytics?.http ?? null;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden px-5 py-4" aria-busy={loading || undefined}>
      <SectionHead title="Last 24 hours" />
      <div className="grid min-h-0 flex-1 grid-cols-2 gap-5">
        <SeriesChart label="DNS queries" total={dns?.total ?? null} bars={dns?.bars ?? null} color="bg-hyper-secondary/80" loading={loading} />
        <SeriesChart label="HTTP requests" total={http?.total ?? null} bars={http?.bars ?? null} color="bg-[#3DA9FC8C]" loading={loading} />
      </div>
    </div>
  );
}

function SeriesChart({
  label,
  total,
  bars,
  color,
  loading,
}: {
  label: string;
  total: number | null;
  bars: number[] | null;
  color: string;
  loading: boolean;
}) {
  const series = loading ? CHART_SKELETON : bars ? padBars(bars) : null;
  const max = loading ? 100 : axisMax(series ? Math.max(0, ...series) : 0);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
      <div className="flex shrink-0 items-end justify-between gap-2">
        <span className="text-[11px] text-hyper-subtle">{label}</span>
        {loading ? <Skeleton className="h-4 w-12" /> : <span className="text-[13px] font-semibold leading-none text-hyper-ink">{compactCount(total)}</span>}
      </div>
      {series ? (
        <div className="flex min-h-0 flex-1 gap-1.5 overflow-hidden">
          <div className="flex w-7 shrink-0 flex-col justify-between py-px text-right text-[10px] leading-none text-hyper-muted" aria-hidden>
            {loading ? (
              <>
                <Skeleton className="ml-auto h-2.5 w-5" />
                <Skeleton className="ml-auto h-2.5 w-4" />
                <Skeleton className="ml-auto h-2.5 w-3" />
              </>
            ) : (
              <>
                <span>{compactCount(max)}</span>
                <span>{compactCount(max / 2)}</span>
                <span>0</span>
              </>
            )}
          </div>
          <div className="relative min-h-0 min-w-0 flex-1">
            <div className="pointer-events-none absolute inset-0 flex flex-col justify-between" aria-hidden>
              <span className="border-t border-hyper-line" />
              <span className="border-t border-hyper-line/60" />
              <span className="border-t border-hyper-line" />
            </div>
            <div
              className="relative flex h-full min-h-0 items-end gap-[3px]"
              role={loading ? "status" : undefined}
              aria-label={loading ? "Loading chart" : `${label} over 24 hours`}
            >
              {series.map((value, index) => (
                <span
                  key={index}
                  className={loading ? "fp-skeleton-rect min-w-0 flex-1" : `min-w-0 flex-1 ${color}`}
                  style={{ height: `${loading ? value : max === 0 ? 0 : (value / max) * 100}%` }}
                />
              ))}
            </div>
          </div>
        </div>
      ) : (
        <p className="flex min-h-0 flex-1 items-center text-[12px] text-hyper-subtle">Not reported by Cloudflare</p>
      )}
      <div className="flex shrink-0 gap-1.5 text-[10px] text-hyper-muted">
        <span className="w-7 shrink-0" aria-hidden />
        <span className="flex min-w-0 flex-1 justify-between">
          <span>24h ago</span>
          <span>12h</span>
          <span>Now</span>
        </span>
      </div>
    </div>
  );
}

function padBars(values: number[]): number[] {
  const next = values.slice(-24);
  while (next.length < 24) next.unshift(0);
  return next;
}

function axisMax(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(value));
  const n = value / exp;
  const nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return nice * exp;
}

function RedirectsTab({
  canonical,
  canonicalDetail,
  rules,
  loading,
  writesAllowed,
  preview,
  notice,
  failed,
  onRetry,
  onCanonical,
  onAdd,
  onEdit,
  onToggle,
  onDelete,
}: {
  canonical: "On" | "Off" | null;
  canonicalDetail: string | null;
  rules: HostRule[];
  loading: boolean;
  writesAllowed: boolean;
  preview: boolean;
  notice: string;
  failed: boolean;
  onRetry: () => void;
  onCanonical: (next: boolean) => void;
  onAdd: () => void;
  onEdit: (rule: HostRule) => void;
  onToggle: (rule: HostRule) => void;
  onDelete: (rule: HostRule) => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {notice ? (
        <p className="px-5 pt-2 text-[11px] text-hyper-danger">
          {notice}{" "}
          {failed ? (
            <button type="button" className="font-medium text-hyper-primary" onClick={onRetry}>
              Retry
            </button>
          ) : null}
        </p>
      ) : null}
      {preview ? <p className="px-5 pt-2 text-[11px] text-hyper-warning">Settings are read-only in preview.</p> : null}
      <div className="flex items-center justify-between gap-3 border-b border-hyper-line px-5 py-3">
        <div className="min-w-0">
          <p className="text-[13px] font-medium text-hyper-ink">Canonical host</p>
          <p className="truncate text-[11px] text-hyper-muted">{canonicalDetail || "Redirect www to apex."}</p>
        </div>
        {loading || canonical == null ? (
          <Skeleton className="h-4 w-8" />
        ) : (
          <button
            type="button"
            role="switch"
            aria-checked={canonical === "On"}
            aria-label="Canonical host"
            disabled={!writesAllowed}
            className="defaults-switch"
            onClick={() => onCanonical(canonical !== "On")}
          />
        )}
      </div>
      {loading ? (
        <div className="flex flex-col gap-3 p-5" aria-busy="true">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-4/5" />
        </div>
      ) : rules.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-5 text-center">
          <p className="text-[13px] font-medium text-hyper-ink">No redirects yet</p>
          <p className="text-[12px] text-hyper-muted">Add a single redirect to rewrite or canonicalize a host.</p>
          {writesAllowed ? (
            <button type="button" className="fp-btn fp-btn-primary fp-btn-sm mt-2" onClick={onAdd}>
              <PlusIcon size={13} />
              Add redirect
            </button>
          ) : null}
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between gap-3 px-5 py-2">
            <span className="text-[12px] text-hyper-muted">
              {rules.length} redirect{rules.length === 1 ? "" : "s"}
            </span>
            {writesAllowed ? (
              <button type="button" className="fp-btn fp-btn-primary fp-btn-sm" onClick={onAdd}>
                <PlusIcon size={13} />
                Add redirect
              </button>
            ) : null}
          </div>
          <div className="grid grid-cols-[minmax(10rem,1fr)_minmax(10rem,1fr)_7.5rem_4.5rem_2rem] items-center gap-3 px-5 pb-1.5 text-[10px] uppercase tracking-[0.08em] text-hyper-muted">
            <span>From</span>
            <span>To</span>
            <span>Status</span>
            <span>Enabled</span>
            <span />
          </div>
          <ul className="min-h-0 flex-1 overflow-y-auto">
            {rules.map((rule) => (
              <li key={rule.id ?? rule.name} className="grid grid-cols-[minmax(10rem,1fr)_minmax(10rem,1fr)_7.5rem_4.5rem_2rem] items-center gap-3 border-t border-hyper-line px-5 py-3">
                <span className="truncate font-mono text-[12px] text-hyper-ink">{rule.scope || "—"}</span>
                <span className="truncate font-mono text-[12px] text-hyper-subtle">{rule.summary === "Redirect" ? rule.name : rule.summary}</span>
                <span className="bg-hyper-tint px-[6px] py-[2px] text-[10px] font-medium text-hyper-subtle">301 Permanent</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={rule.enabled !== false}
                  aria-label={`Enable ${rule.name}`}
                  disabled={!writesAllowed}
                  className="defaults-switch"
                  onClick={() => onToggle(rule)}
                />
                <span className="flex justify-end">
                  {writesAllowed ? (
                    <KebabMenu
                      label={`Actions for ${rule.name}`}
                      items={[
                        { label: "Edit…", onClick: () => onEdit(rule) },
                        { label: "Delete…", danger: true, onClick: () => onDelete(rule) },
                      ]}
                    />
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function SecurityColumn({
  zoneName,
  zoneId,
  ssl,
  minTls,
  https,
  loading,
  writesAllowed,
  preview,
  toggleBusy,
  notice,
  failed,
  onRetry,
  onHttps,
  onSsl,
  onTls,
}: {
  zoneName: string | null;
  zoneId: string | null;
  ssl: string | null;
  minTls: string | null;
  https: "On" | "Off" | null;
  loading: boolean;
  writesAllowed: boolean;
  preview: boolean;
  toggleBusy: string;
  notice: string;
  failed: boolean;
  onRetry: () => void;
  onHttps: (next: boolean) => void;
  onSsl: () => void;
  onTls: () => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-y-auto px-5 py-4" aria-busy={loading || undefined}>
      <SectionHead title="Security" />
      {zoneName ? (
        <ul className="flex shrink-0 flex-col">
          <NameRow label="Zone" value={zoneName} href={cloudflareDashUrl("route", zoneName)} />
          <IdRow label="Zone ID" value={zoneId} loading={loading} />
        </ul>
      ) : null}
      {notice ? (
        <p className="text-[11px] text-hyper-danger">
          {notice}{" "}
          {failed ? (
            <button type="button" className="font-medium text-hyper-primary" onClick={onRetry}>
              Retry
            </button>
          ) : null}
        </p>
      ) : null}
      {preview ? <p className="text-[11px] leading-snug text-hyper-warning">Settings are read-only in preview.</p> : null}
      <ul className="flex min-h-0 flex-1 flex-col">
        <SettingRow
          label="SSL/TLS"
          value={ssl ?? "—"}
          loading={loading}
          trailing={writesAllowed ? <KebabMenu label="SSL actions" items={[{ label: "Change SSL mode…", onClick: onSsl }]} /> : undefined}
        />
        <SettingRow
          label="Always HTTPS"
          loading={loading}
          trailing={
            https == null ? (
              <span className="text-[11px] text-hyper-muted">—</span>
            ) : (
              <button
                type="button"
                role="switch"
                aria-checked={https === "On"}
                aria-label="Always HTTPS"
                disabled={!writesAllowed || toggleBusy === "https"}
                className="defaults-switch"
                onClick={() => onHttps(https !== "On")}
              />
            )
          }
        />
        <SettingRow
          label="Min TLS"
          value={minTls ? (minTls === "1.2" ? "1.2 (recommended)" : minTls) : "—"}
          loading={loading}
          trailing={writesAllowed ? <KebabMenu label="TLS actions" items={[{ label: "Change min TLS…", onClick: onTls }]} /> : undefined}
        />
      </ul>
    </div>
  );
}

function ProtectionColumn({
  bots,
  waf,
  access,
  loading,
  writesAllowed,
  toggleBusy,
  onBots,
  onWaf,
}: {
  bots: "On" | "Off" | null;
  waf: "On" | "Off" | null;
  access: HostAccess[] | null;
  loading: boolean;
  writesAllowed: boolean;
  toggleBusy: string;
  onBots: (next: boolean) => void;
  onWaf: (next: boolean) => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 overflow-y-auto px-5 py-4" aria-busy={loading || undefined}>
      <SectionHead title="Protection" />
      <ul className="flex min-h-0 flex-1 flex-col">
        <SettingRow
          label="WAF"
          loading={loading}
          trailing={
            waf == null ? (
              <span className="text-[11px] text-hyper-muted">—</span>
            ) : (
              <button
                type="button"
                role="switch"
                aria-checked={waf === "On"}
                aria-label="WAF managed rules"
                disabled={!writesAllowed || toggleBusy === "waf"}
                className="defaults-switch"
                onClick={() => onWaf(waf !== "On")}
              />
            )
          }
        />
        <SettingRow
          label="Bot Fight"
          loading={loading}
          trailing={
            bots == null ? (
              <span className="text-[11px] text-hyper-muted">—</span>
            ) : (
              <button
                type="button"
                role="switch"
                aria-checked={bots === "On"}
                aria-label="Bot Fight mode"
                disabled={!writesAllowed || toggleBusy === "bot_fight"}
                className="defaults-switch"
                onClick={() => onBots(bots !== "On")}
              />
            )
          }
        />
        <SettingRow
          label="Access"
          value={access == null && !loading ? "Not reported by Cloudflare" : access?.[0] ? access[0].name : "No Access app"}
          loading={loading}
        />
      </ul>
    </div>
  );
}

function SettingRow({
  label,
  hint,
  value,
  loading,
  trailing,
}: {
  label: string;
  hint?: string;
  value?: string;
  loading?: boolean;
  trailing?: ReactNode;
}) {
  return (
    <li className="flex min-h-[48px] items-center justify-between gap-2 border-b border-hyper-line py-2">
      <span className="min-w-0">
        <span className="block truncate text-[12px] text-hyper-ink">{label}</span>
        {hint ? <span className="block truncate text-[11px] text-hyper-subtle">{hint}</span> : null}
      </span>
      <span className="flex shrink-0 items-center justify-end gap-1.5">
        {loading ? <Skeleton className="h-3 w-12" /> : value ? <span className="truncate text-right text-[11px] font-medium text-hyper-ink">{value}</span> : null}
        {trailing}
      </span>
    </li>
  );
}

function RedirectDialog({
  zoneName,
  rule,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  zoneName: string;
  rule?: HostRule;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (draft: { name: string; path: string; to: string; enabled: boolean }) => void;
}) {
  const [from, setFrom] = useState(rule?.scope || `${zoneName}/*`);
  const [to, setTo] = useState(rule && rule.summary !== "Redirect" ? rule.summary : "https://");
  const [status, setStatus] = useState("301");
  const [enabled, setEnabled] = useState(rule?.enabled !== false);
  return (
    <FormDialog
      title={rule ? "Edit redirect" : "Add redirect"}
      subtitle={`Single redirect on ${zoneName}`}
      busy={busy}
      submitLabel="Save redirect"
      submitDisabled={!from.trim() || !to.trim()}
      notice={notice}
      onClose={onClose}
      onSubmit={() => {
        const parsed = parseRedirectFrom(from);
        onSubmit({
          name: rule?.name || `Redirect ${parsed.path || from}`,
          path: parsed.path,
          to: to.trim(),
          enabled,
        });
      }}
    >
      <label className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-hyper-ink">From</span>
        <input className="h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring" value={from} onChange={(event) => setFrom(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-hyper-ink">To</span>
        <input className="h-[34px] w-full bg-hyper-canvas px-2.5 font-mono text-[13px] text-hyper-ink outline outline-1 -outline-offset-1 outline-hyper-ring" value={to} onChange={(event) => setTo(event.target.value)} />
      </label>
      <SelectField label="Status" value={status} onChange={setStatus}>
        <option value="301">301 Permanent</option>
        <option value="302">302 Temporary</option>
        <option value="307">307 Temporary</option>
        <option value="308">308 Permanent</option>
      </SelectField>
      <div className="flex items-center justify-between gap-3">
        <span className="text-[12px] font-medium text-hyper-ink">Enabled</span>
        <button type="button" role="switch" aria-checked={enabled} aria-label="Enabled" className="defaults-switch" onClick={() => setEnabled((value) => !value)} />
      </div>
    </FormDialog>
  );
}

function AllowHttpDialog({
  zoneName,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  zoneName: string;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
    <FormDialog
      title="Allow HTTP?"
      subtitle={`Always HTTPS · zone-wide setting on ${zoneName}`}
      busy={busy}
      submitLabel="Allow HTTP"
      notice={notice}
      onClose={onClose}
      onSubmit={onSubmit}
    >
      <p className="flex items-start gap-2 text-[12px] leading-snug text-hyper-warning">
        <WarningIcon size={14} className="mt-0.5 shrink-0" />
        Always HTTPS is on. Allowing HTTP will let plaintext requests reach your origin.
      </p>
      <p className="text-[11px] text-hyper-muted">The toggle only flips after you confirm.</p>
    </FormDialog>
  );
}

function parseRedirectFrom(value: string): { path: string } {
  const trimmed = value.trim().replace(/^https?:\/\//, "");
  const slash = trimmed.indexOf("/");
  if (slash < 0) return { path: "" };
  return { path: trimmed.slice(slash) };
}

function compactCount(value: number | null): string {
  if (value == null) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1).replace(/\.0$/, "")}K`;
  return String(value);
}

function SslModal({
  current,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  current: string | null;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (value: (typeof SSL_OPTIONS)[number]["value"]) => void;
}) {
  const selected = SSL_OPTIONS.find((item) => item.label === current)?.value ?? "full";
  const [value, setValue] = useState<(typeof SSL_OPTIONS)[number]["value"]>(selected);
  return (
    <FormDialog
      title="Change SSL mode"
      subtitle="Encryption between visitors, Cloudflare, and your origin."
      busy={busy}
      submitLabel="Save"
      notice={notice}
      onClose={onClose}
      onSubmit={() => onSubmit(value)}
    >
      <div className="flex flex-col gap-2" role="radiogroup" aria-label="SSL mode">
        {SSL_OPTIONS.map((item) => {
          const selected = value === item.value;
          const hint =
            item.value === "off"
              ? "No encryption"
              : item.value === "flexible"
                ? "Visitor → Cloudflare only"
                : item.value === "full"
                  ? "End-to-end, any origin cert"
                  : "End-to-end, valid origin cert required";
          return (
            <button
              key={item.value}
              type="button"
              role="radio"
              aria-checked={selected}
              className={`flex flex-col items-start gap-0.5 px-3 py-2.5 text-left outline outline-1 -outline-offset-1 ${selected ? "outline-hyper-primary bg-hyper-tint" : "outline-hyper-line"}`}
              onClick={() => setValue(item.value)}
            >
              <span className="text-[13px] font-medium text-hyper-ink">{item.label}</span>
              <span className="text-[11px] text-hyper-muted">{hint}</span>
            </button>
          );
        })}
      </div>
      {value === "strict" ? <p className="text-[11px] text-hyper-muted">Full (strict) requires a valid origin cert.</p> : null}
    </FormDialog>
  );
}

function TlsModal({
  current,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  current: string | null;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: (value: "1.0" | "1.1" | "1.2" | "1.3") => void;
}) {
  const [value, setValue] = useState<"1.0" | "1.1" | "1.2" | "1.3">(current === "1.0" || current === "1.1" || current === "1.2" || current === "1.3" ? current : "1.2");
  return (
    <FormDialog
      title="Change minimum TLS?"
      subtitle="Visitors below this TLS version are refused. This is a zone setting."
      busy={busy}
      submitLabel="Save"
      notice={notice}
      onClose={onClose}
      onSubmit={() => onSubmit(value)}
    >
      <SelectField label="Minimum TLS" value={value} onChange={(next) => setValue(next as "1.0" | "1.1" | "1.2" | "1.3")}>
        {["1.0", "1.1", "1.2", "1.3"].map((item) => (
          <option key={item} value={item}>
            {item}
          </option>
        ))}
      </SelectField>
    </FormDialog>
  );
}

function OriginModal({ onClose }: { onClose: () => void }) {
  return (
    <FormDialog
      title="Origin certificate"
      subtitle="Flarepunk does not probe your origin. Check the certificate Cloudflare presents to the origin in SSL/TLS → Origin Server."
      busy={false}
      submitLabel="Close"
      notice=""
      onClose={onClose}
      onSubmit={onClose}
    >
      <p className="flex items-start gap-2 text-[12px] leading-snug text-hyper-subtle">
        <InfoIcon size={14} className="mt-0.5 shrink-0" />
        Flexible SSL encrypts the visitor hop only. Full (strict) needs a valid certificate on the origin.
      </p>
    </FormDialog>
  );
}

function ConfirmSetting({
  title,
  subtitle,
  submitLabel,
  busy,
  notice,
  onClose,
  onSubmit,
}: {
  title: string;
  subtitle: string;
  submitLabel: string;
  busy: boolean;
  notice: string;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
    <FormDialog title={title} subtitle={subtitle} busy={busy} submitLabel={submitLabel} notice={notice} onClose={onClose} onSubmit={onSubmit}>
      <p className="text-[12px] leading-snug text-hyper-subtle">This write applies to the whole zone, not only this host.</p>
    </FormDialog>
  );
}

function neighborLabel(row: HostDnsRecord): string {
  if (row.type === "MX") return "MX · not proxied";
  if (row.proxied === false) return "DNS only";
  if (row.content?.includes("pages.dev")) return "Pages";
  if (row.type) return row.type;
  return "DNS";
}

function rulePhases(rules: HostRule[]): string {
  const labels = [...new Set(rules.map((rule) => rule.phase.replace(/ rule$/i, "").toLowerCase()))];
  return labels.length ? labels.join(" · ") : "No extra rules";
}

function certificateHint(cert: HostHealth["certificate"]): string | undefined {
  if (!cert) return undefined;
  const bits = [cert.type, cert.expiresOn ? `renews ${formatDay(cert.expiresOn)}` : null].filter(Boolean);
  return bits.length ? bits.join(" · ") : undefined;
}

function formatDay(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return value;
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function missing(value: string): string | null {
  if (!value || value === "Unavailable" || value === "N/A") return null;
  return value;
}

function onOff(value: string): "On" | "Off" | null {
  if (value === "On" || value === "Off") return value;
  return null;
}

function blankHealth(host: string, workersDev: boolean): HostHealth {
  return {
    hostname: host,
    kind: workersDev ? "workers.dev" : "zone",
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
}

function errorCopy(code: string): string {
  if (code === "reconnect" || code === "host_unauthorized") return "Reconnect Cloudflare to read this host.";
  if (code === "host_write_unauthorized") return "Cloudflare refused the write. Reconnect so the grant includes zone settings write.";
  if (code === "not_found") return "This host is not in the connected Worker scan.";
  if (code === "invalid_input") return "That value isn't valid for this setting.";
  if (code === "not_eligible") return "This zone isn't eligible for that default from this Worker.";
  if (code === "zone_paused") return "The zone is paused, so Cloudflare won't take this write.";
  if (code === "paid_bot") return "This zone uses paid bot protection. Flarepunk won't switch Bot Fight Mode.";
  if (code === "dns_missing") return "Both hostnames need DNS before a canonical redirect can be created.";
  if (code === "worker_not_selected") return "Choose a Worker on the Connect screen.";
  if (code === "not_connected") return "Connect Cloudflare and choose a Worker.";
  if (code === "cloudflare_request_failed") return "Couldn't load this host from Cloudflare.";
  return "Could not save that change.";
}
