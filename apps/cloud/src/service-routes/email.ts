import { accountJson } from "../cf-account.ts";
import { cfGet, cfStatus } from "../cf.ts";
import type { Env } from "../env.ts";
import type { InfraDocument } from "../infra-cache.ts";
import { boundResource, dataError, loadConnectionDocument, openGrant } from "./helpers.ts";

// A Worker subrequest to api.cloudflare.com is rewritten onto this Worker's account.
// The trailing dot is the same host, but it misses that rewrite, so the bearer token is used as sent.
const API = "https://api.cloudflare.com./client/v4";
const HOURS = 24;
const BINDING_ID = /^[A-Za-z0-9_-]+$/;
const ZONE_ID = /^[a-f0-9]{32}$/i;
const SUBDOMAIN_ID = /^[A-Za-z0-9]{1,32}$/;
// Zone writes only, and only the one endpoint this pane edits.
const SUBDOMAIN_WRITE = /^\/zones\/[a-f0-9]{32}\/email\/sending\/subdomains\/[A-Za-z0-9]{1,32}$/i;

export type EmailDnsKind = "MX" | "SPF" | "DKIM";
export type EmailDnsState = "ok" | "missing" | "mismatch" | "unknown";

export type EmailDnsRow = {
  kind: EmailDnsKind;
  type: string;
  name: string;
  expected: string;
  actual: string | null;
  state: EmailDnsState;
};

export type EmailDomainRow = {
  zoneId: string | null;
  zoneName: string | null;
  tag: string | null;
  name: string;
  enabled: boolean | null;
  returnPathDomain: string | null;
  created: string | null;
  dkimSelector: string | null;
  previewEnabled: boolean | null;
  dropSuppressedRecipients: boolean | null;
};

export type EmailMetrics = {
  sent: number;
  delivered: number;
  bounced: number;
  rejected: number;
  failed: number;
  complaints: number | null;
  priorSent: number | null;
  topProvider: string | null;
  attribution: { customer: number; nonCustomer: number } | null;
  bars: { sent: number[]; delivered: number[]; failed: number[] };
};

export type EmailHealth = {
  binding: string;
  onboarded: boolean;
  domains: EmailDomainRow[];
  selected: EmailDomainRow | null;
  dns: { records: EmailDnsRow[]; checkedAt: string; error: string | null } | null;
  metrics24h: EmailMetrics | null;
  notes: string[];
};

type SubdomainResult = {
  enabled?: boolean;
  name?: string;
  tag?: string;
  created?: string;
  dkim_selector?: string;
  drop_suppressed_recipients?: boolean;
  preview_enabled?: boolean;
  return_path_domain?: string;
};

type BindingResult = {
  type?: string;
  name?: string;
  destination_address?: string;
  allowed_sender_addresses?: unknown;
};

type DnsExpectation = {
  type?: string;
  name?: string;
  content?: string;
  priority?: number;
};

type GqlGroup = {
  count?: number;
  dimensions?: {
    datetimeHour?: string;
    status?: string;
    sendingDomain?: string;
    errorAttribution?: string;
    provider?: string;
  };
};

type GqlBody = {
  errors?: unknown[];
  data?: {
    viewer?: {
      zones?: {
        hourly?: GqlGroup[];
        totals?: GqlGroup[];
        prior?: GqlGroup[];
        attribution?: GqlGroup[];
        complaints?: GqlGroup[];
      }[];
    };
  };
};

export type StatusCounts = { sent: number; delivered: number; bounced: number; rejected: number; failed: number };

export function bindingId(value: unknown): string | null {
  if (typeof value !== "string" || !BINDING_ID.test(value) || value.includes("/") || value.includes("?")) return null;
  return value;
}

// allowed_sender_addresses may be `you@example.com` or `noreply@example.com`.
export function domainOfAddress(address: unknown): string | null {
  if (typeof address !== "string") return null;
  const trimmed = address.trim().replace(/^.*</, "").replace(/>.*$/, "");
  const at = trimmed.lastIndexOf("@");
  if (at <= 0) return null;
  const domain = trimmed.slice(at + 1).trim().toLowerCase();
  return /^[a-z0-9*-]+(?:\.[a-z0-9-]+)+$/.test(domain) ? domain : null;
}

export function senderDomains(addresses: unknown): string[] {
  if (!Array.isArray(addresses)) return [];
  const seen = new Set<string>();
  for (const row of addresses) {
    const domain = domainOfAddress(row);
    if (domain) seen.add(domain);
  }
  return [...seen];
}

// A wildcard subdomain (*.example.com) signs for the base and every child.
export function coversDomain(subdomain: string, domain: string): boolean {
  const name = String(subdomain ?? "").trim().toLowerCase();
  const target = String(domain ?? "").trim().toLowerCase();
  if (!name || !target) return false;
  if (name === target) return true;
  if (!name.startsWith("*.")) return false;
  const base = name.slice(2);
  return target === base || target.endsWith(`.${base}`);
}

// Wildcard rows group by sendingDomain, so each row has to be attributed back to the
// wildcard it belongs to. A concrete subdomain with its own row is counted there instead.
export function metricDomainMatch(subdomain: string, sendingDomain: string, siblingNames: Set<string>): boolean {
  const name = String(subdomain ?? "").trim().toLowerCase();
  if (!name.includes("*")) return true;
  const row = String(sendingDomain ?? "").trim().toLowerCase();
  if (!row) return false;
  if (siblingNames.has(row)) return false;
  return coversDomain(name, row);
}

export function normalizeRecord(value: unknown): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/"/g, "")
    .replace(/\s+/g, "");
}

export function dnsKind(record: DnsExpectation): EmailDnsKind | null {
  const type = String(record.type ?? "").toUpperCase();
  if (type === "MX") return "MX";
  if (type !== "TXT") return null;
  return normalizeRecord(record.content).startsWith("v=spf1") ? "SPF" : "DKIM";
}

export function recordState(expected: DnsExpectation, actual: DnsExpectation[]): EmailDnsState {
  if (actual.length === 0) return "missing";
  const want = normalizeRecord(expected.content);
  return actual.some((row) => normalizeRecord(row.content) === want) ? "ok" : "mismatch";
}

export function statusCounts(rows: { status?: string; count?: number }[]): StatusCounts {
  const counts: StatusCounts = { sent: 0, delivered: 0, bounced: 0, rejected: 0, failed: 0 };
  for (const row of rows) {
    const count = typeof row.count === "number" && Number.isFinite(row.count) ? row.count : 0;
    counts.sent += count;
    const status = String(row.status ?? "").toLowerCase();
    if (status === "delivered") counts.delivered += count;
    else if (status === "deliveryfailed") counts.bounced += count;
    else if (status === "rejected") counts.rejected += count;
    else if (status === "failed") counts.failed += count;
  }
  return counts;
}

export function hourBars(points: { hour: string; value: number }[], end: Date): number[] {
  const bars = Array(HOURS).fill(0) as number[];
  const endHour = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate(), end.getUTCHours());
  for (const point of points) {
    const ms = Date.parse(point.hour);
    if (Number.isNaN(ms) || !Number.isFinite(point.value)) continue;
    const at = new Date(ms);
    const index =
      HOURS - 1 - Math.floor((endHour - Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), at.getUTCHours())) / 3_600_000);
    if (index < 0 || index >= HOURS) continue;
    bars[index] += point.value;
  }
  return bars;
}

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : request.method === "GET" ? "health" : "";
  const id = bindingId(body.id) ?? bindingId(new URL(request.url).searchParams.get("id"));
  if (!action || !id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openGrant(request, env);
  if (open instanceof Response) return open;
  if (!open.row.account_id) return Response.json({ error: "not_connected" }, { status: 401 });
  if (!open.row.script_name) return Response.json({ error: "worker_not_selected" }, { status: 409 });
  let document: InfraDocument;
  try {
    document = await loadConnectionDocument(env, open.token, open.row, open.row.account_id, open.row.script_name);
  } catch (error) {
    return dataError(error, "email_unauthorized");
  }
  if (!boundResource(document, "send_email", id)) return Response.json({ error: "not_found" }, { status: 404 });
  try {
    if (action === "health") {
      const requested = typeof body.domain === "string" ? body.domain.trim() : "";
      return Response.json(await readHealth(open.token, open.row.account_id, document, id, requested));
    }
    if (action === "setting") return Response.json(await writeSetting(open.token, open.row.account_id, document, id, body));
    return Response.json({ error: "invalid_input" }, { status: 400 });
  } catch (error) {
    return dataError(error, action === "health" ? "email_unauthorized" : "email_write_unauthorized");
  }
}

async function readHealth(token: string, accountId: string, document: InfraDocument, id: string, requested: string): Promise<EmailHealth> {
  const notes: string[] = [];
  const binding = await readBinding(token, accountId, scriptFor(document, id), id);
  const senderDomainList = senderDomains(binding.allowedSenderAddresses);
  const zones = await writableZones(token, accountId, document, senderDomainList, notes);
  const rows: EmailDomainRow[] = [];
  const seen = new Set<string>();
  for (const zone of zones) {
    const subdomains = await readSubdomains(token, zone.zoneId, zone.zoneName, notes);
    for (const row of subdomains) {
      const key = `${zone.zoneId}:${row.tag}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // A binding with allowed_sender_addresses only owns the domains it can actually send from.
      if (senderDomainList.length > 0 && !senderDomainList.some((domain) => coversDomain(row.name, domain))) continue;
      rows.push(row);
    }
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  const selected = rows.find((row) => row.name.toLowerCase() === requested.toLowerCase()) ?? rows[0] ?? null;
  const siblingNames = new Set(
    rows.filter((row) => row !== selected && !row.name.includes("*")).map((row) => row.name.toLowerCase()),
  );
  const [dns, metrics24h] = selected
    ? await Promise.all([readDns(token, selected), readMetrics(token, selected, siblingNames)])
    : [null, null];
  if (selected && !selected.zoneId) notes.push("no_zone");
  return {
    binding: id,
    onboarded: rows.length > 0,
    domains: rows,
    selected,
    dns,
    metrics24h,
    notes,
  };
}

async function writeSetting(token: string, accountId: string, document: InfraDocument, id: string, body: Record<string, unknown>): Promise<{
  previewEnabled: boolean | null;
  dropSuppressedRecipients: boolean | null;
}> {
  const zoneId = typeof body.zoneId === "string" ? body.zoneId.trim() : "";
  const tag = typeof body.tag === "string" ? body.tag.trim() : "";
  const key =
    body.key === "preview" ? "preview_enabled" : body.key === "drop_suppressed" ? "drop_suppressed_recipients" : "";
  if (!ZONE_ID.test(zoneId) || !SUBDOMAIN_ID.test(tag) || !key) throw new Error("invalid_input");
  // Only zones this project can send from, so a bad id can never reach another zone.
  const binding = await readBinding(token, accountId, scriptFor(document, id), id);
  const zones = await writableZones(token, accountId, document, senderDomains(binding.allowedSenderAddresses), []);
  if (!zones.some((zone) => zone.zoneId === zoneId)) throw new Error("invalid_input");
  const subdomains = await readSubdomains(token, zoneId, null, []);
  if (!subdomains.some((row) => row.tag === tag)) throw new Error("not_found");
  const response = await zoneWrite(token, `/zones/${zoneId}/email/sending/subdomains/${tag}`, { [key]: body.enabled === true });
  if (response.status === 401 || response.status === 403) throw new Error("email_write_unauthorized");
  if (!response.ok || response.body?.success === false) throw new Error("cloudflare_request_failed");
  const result = response.body?.result ?? {};
  return {
    previewEnabled: typeof result.preview_enabled === "boolean" ? result.preview_enabled : null,
    dropSuppressedRecipients: typeof result.drop_suppressed_recipients === "boolean" ? result.drop_suppressed_recipients : null,
  };
}

// Zones the project can send from: the zones its Worker routes and custom domains live in,
// plus the zones that own an allowed_sender_addresses domain.
async function writableZones(
  token: string,
  accountId: string,
  document: InfraDocument,
  senderDomainList: string[],
  notes: string[],
): Promise<{ zoneId: string; zoneName: string }[]> {
  const zones: { zoneId: string; zoneName: string }[] = [];
  const seen = new Set<string>();
  for (const route of document.routes) {
    if (!route.zoneId || seen.has(route.zoneId)) continue;
    seen.add(route.zoneId);
    zones.push({ zoneId: route.zoneId, zoneName: route.zoneName || route.zone });
  }
  for (const domain of senderDomainList) {
    if (zones.some((zone) => coversDomain(zone.zoneName, domain) || zone.zoneName === domain)) continue;
    const zone = await lookupZone(token, accountId, domain);
    if (!zone) {
      if (!notes.includes("zone_unresolved")) notes.push("zone_unresolved");
      continue;
    }
    if (seen.has(zone.zoneId)) continue;
    seen.add(zone.zoneId);
    zones.push(zone);
  }
  return zones;
}

function scriptFor(document: InfraDocument, id: string): string {
  const owner = document.workers.find((worker) => worker.bindings.some((binding) => binding.type === "send_email" && binding.resourceId === id));
  return owner?.script || document.primary;
}

async function readBinding(
  token: string,
  accountId: string,
  script: string,
  name: string,
): Promise<{ allowedSenderAddresses: unknown; destinationAddress: string | null }> {
  try {
    const settings = await accountJson<{ bindings?: BindingResult[] }>(
      token,
      "GET",
      `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/settings`,
      undefined,
      "email_unauthorized",
    );
    const row = (Array.isArray(settings?.bindings) ? settings.bindings : []).find(
      (binding) => binding?.type === "send_email" && String(binding?.name ?? "") === name,
    );
    return {
      allowedSenderAddresses: row?.allowed_sender_addresses,
      destinationAddress: typeof row?.destination_address === "string" && row.destination_address ? row.destination_address : null,
    };
  } catch {
    // Settings read is a hint, not the source of truth for the domain list.
    return { allowedSenderAddresses: undefined, destinationAddress: null };
  }
}

async function lookupZone(token: string, accountId: string, domain: string): Promise<{ zoneId: string; zoneName: string } | null> {
  const labels = domain.split(".");
  for (let index = 0; index < labels.length - 1 && index < 3; index += 1) {
    const name = labels.slice(index).join(".");
    const response = await cfStatus<{ result?: { id?: string; name?: string }[] }>(
      token,
      "GET",
      `/zones?${new URLSearchParams({ name, "account.id": accountId, per_page: "1" }).toString()}`,
    );
    const zone = response.body?.result?.[0];
    if (response.status === 200 && zone?.id && zone.name) return { zoneId: zone.id, zoneName: zone.name };
  }
  return null;
}

async function readSubdomains(
  token: string,
  zoneId: string,
  zoneName: string | null,
  notes: string[],
): Promise<EmailDomainRow[]> {
  try {
    const body = await cfGet<{ result?: SubdomainResult[] }>(token, `/zones/${zoneId}/email/sending/subdomains?per_page=100`);
    return (Array.isArray(body.result) ? body.result : [])
      .filter((row) => typeof row.name === "string" && row.name)
      .map((row) => domainRow(zoneId, zoneName, row));
  } catch {
    if (!notes.includes("email_service_unavailable")) notes.push("email_service_unavailable");
    return [];
  }
}

function domainRow(zoneId: string | null, zoneName: string | null, row: SubdomainResult): EmailDomainRow {
  return {
    zoneId,
    zoneName,
    tag: typeof row.tag === "string" && row.tag ? row.tag : null,
    name: String(row.name ?? ""),
    enabled: typeof row.enabled === "boolean" ? row.enabled : null,
    returnPathDomain: typeof row.return_path_domain === "string" && row.return_path_domain ? row.return_path_domain : null,
    created: typeof row.created === "string" && row.created ? row.created : null,
    dkimSelector: typeof row.dkim_selector === "string" && row.dkim_selector ? row.dkim_selector : null,
    previewEnabled: typeof row.preview_enabled === "boolean" ? row.preview_enabled : null,
    dropSuppressedRecipients: typeof row.drop_suppressed_recipients === "boolean" ? row.drop_suppressed_recipients : null,
  };
}

// The DNS endpoint returns the records Cloudflare expects, not whether they exist.
// Comparing them with the zone's live records needs DNS Read.
async function readDns(token: string, domain: EmailDomainRow): Promise<{ records: EmailDnsRow[]; checkedAt: string; error: string | null }> {
  const checkedAt = new Date().toISOString();
  if (!domain.zoneId || !domain.tag) return { records: [], checkedAt, error: "no_zone" };
  let expected: DnsExpectation[];
  try {
    const body = await cfGet<{ result?: DnsExpectation[] }>(
      token,
      `/zones/${domain.zoneId}/email/sending/subdomains/${domain.tag}/dns`,
    );
    expected = Array.isArray(body.result) ? body.result : [];
  } catch {
    return { records: [], checkedAt, error: "dns_unavailable" };
  }
  if (expected.length === 0) return { records: [], checkedAt, error: null };
  const names = [...new Set(expected.map((row) => String(row.name ?? "")).filter(Boolean))];
  const actual: DnsExpectation[] = [];
  for (const name of names) {
    const response = await cfStatus<{ result?: DnsExpectation[] }>(
      token,
      "GET",
      `/zones/${domain.zoneId}/dns_records?${new URLSearchParams({ name, per_page: "100" }).toString()}`,
    );
    if (response.status === 401 || response.status === 403) return { records: [], checkedAt, error: "dns_unauthorized" };
    if (response.status !== 200) continue;
    for (const row of Array.isArray(response.body?.result) ? response.body.result : []) actual.push(row);
  }
  const rows: EmailDnsRow[] = [];
  for (const want of expected) {
    const kind = dnsKind(want);
    if (!kind) continue;
    const sameName = actual.filter(
      (row) => String(row.name ?? "").toLowerCase() === String(want.name ?? "").toLowerCase() && String(row.type ?? "").toUpperCase() === String(want.type ?? "").toUpperCase(),
    );
    rows.push({
      kind,
      type: String(want.type ?? ""),
      name: String(want.name ?? ""),
      expected: String(want.content ?? ""),
      actual: sameName[0]?.content == null ? null : String(sameName[0].content),
      state: recordState(want, sameName),
    });
  }
  const order: EmailDnsKind[] = ["MX", "SPF", "DKIM"];
  rows.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  return { records: rows, checkedAt, error: null };
}

async function readMetrics(token: string, domain: EmailDomainRow, siblingNames: Set<string>): Promise<EmailMetrics | null> {
  if (!domain.zoneId) return null;
  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3_600_000);
  const priorStart = new Date(end.getTime() - 2 * HOURS * 3_600_000);
  const variables = {
    zoneTag: domain.zoneId,
    start: start.toISOString(),
    end: end.toISOString(),
    priorStart: priorStart.toISOString(),
    priorEnd: start.toISOString(),
  };
  const safe = domain.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  // A wildcard row (*.example.com) sends from concrete subdomains, so the sendingDomain
  // filter only works for exact names. Wildcards group by sendingDomain and filter here.
  const wildcard = domain.name.includes("*");
  const sending = `datetimeHour_geq: $start, datetimeHour_leq: $end${wildcard ? "" : `, sendingDomain: "${safe}"`}`;
  const prior = `datetimeHour_geq: $priorStart, datetimeHour_leq: $priorEnd${wildcard ? "" : `, sendingDomain: "${safe}"`}`;
  const complaintsFilter = `datetimeHour_geq: $start, datetimeHour_leq: $end${wildcard ? "" : `, sendingDomain: "${safe}"`}`;
  const sendingDims = wildcard ? "datetimeHour status sendingDomain" : "datetimeHour status";
  const complaintDims = wildcard ? "provider sendingDomain" : "provider";
  // isLastEvent keeps one row per message instead of one per status transition.
  const query = (lastEventOnly: boolean) => {
    const keep = lastEventOnly ? ", isLastEvent: 1" : "";
    return `query EmailSending($zoneTag: string!, $start: Time!, $end: Time!, $priorStart: Time!, $priorEnd: Time!) {
      viewer { zones(filter: { zoneTag: $zoneTag }) {
        hourly: emailSendingAdaptiveGroups(limit: 5000, filter: { ${sending}${keep} }) {
          count
          dimensions { ${sendingDims} }
        }
        totals: emailSendingAdaptiveGroups(limit: 1000, filter: { ${sending}${keep} }) {
          count
          dimensions { ${wildcard ? "status sendingDomain" : "status"} }
        }
        prior: emailSendingAdaptiveGroups(limit: 1000, filter: { ${prior}${keep} }) {
          count${wildcard ? "\n          dimensions { sendingDomain }" : ""}
        }
        attribution: emailSendingAdaptiveGroups(limit: 1000, filter: { ${sending}${keep} }) {
          count
          dimensions { ${wildcard ? "errorAttribution sendingDomain" : "errorAttribution"} }
        }
        complaints: emailComplaintsAdaptiveGroups(limit: 1000, filter: { ${complaintsFilter} }) {
          count
          dimensions { ${complaintDims} }
        }
      } }
    }`;
  };
  const mine = (row: GqlGroup): boolean =>
    metricDomainMatch(domain.name, row.dimensions?.sendingDomain ?? "", siblingNames);
  const run = (lastEventOnly: boolean) =>
    cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: query(lastEventOnly), variables }));
  const first = await run(true);
  const firstZone = first.status === 200 && !first.body?.errors ? first.body?.data?.viewer?.zones?.[0] : undefined;
  let zone = firstZone;
  // Older grants can reject the isLastEvent filter, and an empty first page means the
  // dataset does not set it. Either way, fall back to per-event rows.
  if (!zone || asRows(zone.totals).length === 0) {
    const second = await run(false);
    const secondZone = second.status === 200 && !second.body?.errors ? second.body?.data?.viewer?.zones?.[0] : undefined;
    zone = secondZone ?? zone;
  }
  // null means the query itself failed, so the pane says "Not reported by Cloudflare".
  // An empty but successful query is a real zero and must not be turned into a rate.
  if (!zone) return null;
  const totals = asRows(zone.totals).filter(mine);
  const counts = statusCounts(totals);
  const hourly = asRows(zone.hourly).filter(mine);
  const sentBars = hourBars(hourly.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.count) })), end);
  const deliveredBars = hourBars(
    hourly
      .filter((row) => String(row.dimensions?.status ?? "").toLowerCase() === "delivered")
      .map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.count) })),
    end,
  );
  const failedBars = hourBars(
    hourly
      .filter((row) => ["deliveryfailed", "failed"].includes(String(row.dimensions?.status ?? "").toLowerCase()))
      .map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.count) })),
    end,
  );
  const attributionRows = asRows(zone.attribution).filter(mine);
  const attribution =
    attributionRows.length === 0
      ? null
      : {
          customer: attributionRows.filter((row) => row.dimensions?.errorAttribution === "customer").reduce((total, row) => total + num(row.count), 0),
          nonCustomer: attributionRows.filter((row) => row.dimensions?.errorAttribution === "non_customer").reduce((total, row) => total + num(row.count), 0),
        };
  const complaintRows = asRows(zone.complaints).filter(mine);
  // No rows means Cloudflare reported no complaints, not a 0% rate.
  const complaints = complaintRows.length === 0 ? null : complaintRows.reduce((total, row) => total + num(row.count), 0);
  const byProvider = new Map<string, number>();
  for (const row of complaintRows) {
    const provider = String(row.dimensions?.provider ?? "").trim();
    if (!provider) continue;
    byProvider.set(provider, (byProvider.get(provider) ?? 0) + num(row.count));
  }
  const topProvider = [...byProvider.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const priorRows = asRows(zone.prior).filter(mine);
  return {
    sent: counts.sent,
    delivered: counts.delivered,
    bounced: counts.bounced,
    rejected: counts.rejected,
    failed: counts.failed,
    complaints,
    priorSent: priorRows.length === 0 ? null : priorRows.reduce((total, row) => total + num(row.count), 0),
    topProvider,
    attribution,
    bars: { sent: sentBars, delivered: deliveredBars, failed: failedBars },
  };
}

type Envelope<T> = { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] };

async function zoneWrite(token: string, path: string, body: unknown): Promise<{ status: number; ok: boolean; body: Envelope<SubdomainResult> | null }> {
  if (!SUBDOMAIN_WRITE.test(path.split("?")[0] ?? "")) throw new Error("invalid_input");
  const response = await fetch(`${API}${path}`, {
    method: "PATCH",
    body: JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  return {
    status: response.status,
    ok: response.ok,
    body: (await response.json().catch(() => null)) as Envelope<SubdomainResult> | null,
  };
}

function asRows(value: GqlGroup[] | undefined): GqlGroup[] {
  return Array.isArray(value) ? value : [];
}

function num(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
