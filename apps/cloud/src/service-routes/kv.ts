import { cfGet, cfStatus } from "../cf.ts";
import type { Env } from "../env.ts";
import { namespaceId } from "../kv.ts";
import { dataError, openBound } from "./helpers.ts";

const HOURS = 24;
const ID = /^[A-Za-z0-9_-]+$/;

export type KvHealth = {
  name: string;
  id: string;
  createdAt: string | null;
  keyCount: number | null;
  byteCount: number | null;
  accountKeyCount: number | null;
  accountByteCount: number | null;
  ops24h: { reads: number[]; writes: number[]; deletes: number[]; lists: number[]; failed: number[] | null } | null;
  opsToday: { reads: number; writes: number; deletes: number; lists: number } | null;
  opsPrior: { reads: number; writes: number; deletes: number; lists: number } | null;
  failures24h: { total: number; bars: number[]; prior: number | null; latest: string | null } | null;
  readHit24h: { rate: number | null; bars: number[]; prior: number | null; latencyMs: number | null } | null;
};

type NamespaceRow = {
  id?: string;
  title?: string;
  created_on?: string;
  created_at?: string;
};

type GqlRow = {
  sum?: { requests?: number };
  max?: { keyCount?: number; byteCount?: number };
  quantiles?: { latencyMsP50?: number };
  dimensions?: {
    datetimeHour?: string;
    datetime?: string;
    date?: string;
    actionType?: string;
    status?: string;
    actionStatus?: string;
    cacheStatus?: string;
    namespaceId?: string;
  };
};

type GqlBody = {
  errors?: unknown[];
  data?: {
    viewer?: {
      accounts?: {
        hourly?: GqlRow[];
        prior?: GqlRow[];
        today?: GqlRow[];
        failed?: GqlRow[];
        failedPrior?: GqlRow[];
        hits?: GqlRow[];
        hitsPrior?: GqlRow[];
        latency?: GqlRow[];
        storage?: GqlRow[];
        accountStorage?: GqlRow[];
      }[];
    };
  };
};

export function kvNamespaceId(value: unknown): string | null {
  const id = namespaceId(value);
  if (!id || !ID.test(id) || id.includes("/") || id.includes("?")) return null;
  return id;
}

export function actionType(value: unknown): "read" | "write" | "delete" | "list" | null {
  const next = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (next === "read" || next === "write" || next === "delete" || next === "list") return next;
  return null;
}

export function hourBars(points: { hour: string; value: number }[], end: Date): number[] {
  const bars = Array(HOURS).fill(0) as number[];
  const endHour = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate(), end.getUTCHours());
  for (const point of points) {
    const ms = Date.parse(point.hour);
    if (Number.isNaN(ms)) continue;
    const at = new Date(ms);
    const index = HOURS - 1 - Math.floor((endHour - Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), at.getUTCHours())) / 3_600_000);
    if (index < 0 || index >= HOURS) continue;
    bars[index] += Number.isFinite(point.value) ? point.value : 0;
  }
  return bars;
}

export function isFailedStatus(value: unknown): boolean {
  if (typeof value !== "string" || !value) return false;
  const next = value.trim().toLowerCase();
  if (actionType(next)) return false;
  if (next === "success" || next === "ok" || next === "hit" || next === "miss" || next === "found") return false;
  if (next === "error" || next === "fail" || next === "failed" || next === "failure") return true;
  if (/^\d{3}$/.test(next)) return Number(next) >= 400;
  return next.includes("error") || next.includes("fail");
}

export function isHotCache(value: unknown): boolean | null {
  if (typeof value !== "string" || !value) return null;
  const next = value.trim().toLowerCase();
  if (next === "hit" || next === "hot" || next === "edge") return true;
  if (next === "miss" || next === "cold" || next === "origin" || next === "store") return false;
  return null;
}

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : request.method === "GET" ? "health" : "";
  const id = kvNamespaceId(body.id) ?? kvNamespaceId(new URL(request.url).searchParams.get("id"));
  if (!action || !id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openBound(request, env, "kv_namespace", id);
  if (open instanceof Response) return open;
  try {
    if (action === "health") return Response.json(await readHealth(open.token, open.accountId, open.resource));
    return Response.json({ error: "invalid_input" }, { status: 400 });
  } catch (error) {
    return dataError(error, "kv_unauthorized");
  }
}

async function readHealth(token: string, accountId: string, resource: { id: string; name: string }): Promise<KvHealth> {
  const [meta, metrics] = await Promise.all([readNamespace(token, accountId, resource), readMetrics(token, accountId, resource.id)]);
  return {
    name: (typeof meta.title === "string" && meta.title) || resource.name,
    id: resource.id,
    createdAt: isoOrNull(meta.created_on) ?? isoOrNull(meta.created_at),
    keyCount: metrics.keyCount,
    byteCount: metrics.byteCount,
    accountKeyCount: metrics.accountKeyCount,
    accountByteCount: metrics.accountByteCount,
    ops24h: metrics.ops24h,
    opsToday: metrics.opsToday,
    opsPrior: metrics.opsPrior,
    failures24h: metrics.failures24h,
    readHit24h: metrics.readHit24h,
  };
}

async function readNamespace(token: string, accountId: string, resource: { id: string; name: string }): Promise<NamespaceRow> {
  const body = await cfGet<{ result?: NamespaceRow }>(token, `/accounts/${accountId}/storage/kv/namespaces/${encodeURIComponent(resource.id)}`);
  return body.result ?? { id: resource.id, title: resource.name };
}

async function readMetrics(token: string, accountId: string, id: string): Promise<{
  keyCount: number | null;
  byteCount: number | null;
  accountKeyCount: number | null;
  accountByteCount: number | null;
  ops24h: KvHealth["ops24h"];
  opsToday: KvHealth["opsToday"];
  opsPrior: KvHealth["opsPrior"];
  failures24h: KvHealth["failures24h"];
  readHit24h: KvHealth["readHit24h"];
}> {
  const empty = {
    keyCount: null,
    byteCount: null,
    accountKeyCount: null,
    accountByteCount: null,
    ops24h: null,
    opsToday: null,
    opsPrior: null,
    failures24h: null,
    readHit24h: null,
  };
  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3_600_000);
  const prior = new Date(end.getTime() - 2 * HOURS * 3_600_000);
  const today = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  const dayStart = new Date(end.getTime() - 2 * 24 * 3_600_000).toISOString().slice(0, 10);
  const dayEnd = end.toISOString().slice(0, 10);
  const safe = id.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const variables = {
    account: accountId,
    start: start.toISOString(),
    end: end.toISOString(),
    prior: prior.toISOString(),
    today: today.toISOString(),
    dayStart,
    dayEnd,
  };
  const opsQuery = (timeField: "datetimeHour" | "datetime") => `query KvOps($account: string!, $start: Time!, $end: Time!, $prior: Time!, $today: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      hourly: kvOperationsAdaptiveGroups(limit: 10000, filter: { ${timeField}_geq: $start, ${timeField}_leq: $end, namespaceId: "${safe}" }) {
        sum { requests }
        dimensions { ${timeField} actionType }
      }
      prior: kvOperationsAdaptiveGroups(limit: 10000, filter: { ${timeField}_geq: $prior, ${timeField}_leq: $start, namespaceId: "${safe}" }) {
        sum { requests }
        dimensions { actionType }
      }
      today: kvOperationsAdaptiveGroups(limit: 10000, filter: { ${timeField}_geq: $today, ${timeField}_leq: $end, namespaceId: "${safe}" }) {
        sum { requests }
        dimensions { actionType }
      }
      latency: kvOperationsAdaptiveGroups(limit: 100, filter: { ${timeField}_geq: $start, ${timeField}_leq: $end, namespaceId: "${safe}", actionType: "read" }) {
        quantiles { latencyMsP50 }
      }
    } }
  }`;
  const failedQuery = (statusField: "status" | "actionStatus", timeField: "datetimeHour" | "datetime") => `query KvFailed($account: string!, $start: Time!, $end: Time!, $prior: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      failed: kvOperationsAdaptiveGroups(limit: 10000, filter: { ${timeField}_geq: $start, ${timeField}_leq: $end, namespaceId: "${safe}" }) {
        sum { requests }
        dimensions { ${timeField} ${statusField} }
      }
      failedPrior: kvOperationsAdaptiveGroups(limit: 10000, filter: { ${timeField}_geq: $prior, ${timeField}_leq: $start, namespaceId: "${safe}" }) {
        sum { requests }
        dimensions { ${statusField} }
      }
    } }
  }`;
  const hitsQuery = (timeField: "datetimeHour" | "datetime") => `query KvHits($account: string!, $start: Time!, $end: Time!, $prior: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      hits: kvOperationsAdaptiveGroups(limit: 10000, filter: { ${timeField}_geq: $start, ${timeField}_leq: $end, namespaceId: "${safe}", actionType: "read" }) {
        sum { requests }
        dimensions { ${timeField} cacheStatus }
      }
      hitsPrior: kvOperationsAdaptiveGroups(limit: 10000, filter: { ${timeField}_geq: $prior, ${timeField}_leq: $start, namespaceId: "${safe}", actionType: "read" }) {
        sum { requests }
        dimensions { cacheStatus }
      }
    } }
  }`;
  const storageQuery = `query KvStorage($account: string!, $dayStart: Date!, $dayEnd: Date!) {
    viewer { accounts(filter: { accountTag: $account }) {
      storage: kvStorageAdaptiveGroups(limit: 32, filter: { date_geq: $dayStart, date_leq: $dayEnd, namespaceId: "${safe}" }, orderBy: [date_DESC]) {
        max { keyCount byteCount }
        dimensions { date }
      }
      accountStorage: kvStorageAdaptiveGroups(limit: 10000, filter: { date_geq: $dayStart, date_leq: $dayEnd }, orderBy: [date_DESC]) {
        max { keyCount byteCount }
        dimensions { date namespaceId }
      }
    } }
  }`;
  const extraVars = { account: accountId, start: start.toISOString(), end: end.toISOString(), prior: prior.toISOString() };
  const timeField = "datetimeHour" as const;
  const [opsFirst, failedFirst, hitsFirst, storageResponse] = await Promise.all([
    cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: opsQuery(timeField), variables })),
    cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: failedQuery("status", timeField), variables: extraVars })),
    cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: hitsQuery(timeField), variables: extraVars })),
    cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: storageQuery, variables: { account: accountId, dayStart, dayEnd } })),
  ]);
  const opsResponse =
    opsFirst.status === 200 && !opsFirst.body?.errors
      ? opsFirst
      : await cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: opsQuery("datetime"), variables }));
  const failedResponse =
    failedFirst.status === 200 && !failedFirst.body?.errors
      ? failedFirst
      : await cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: failedQuery("actionStatus", timeField), variables: extraVars }));
  const hitsResponse =
    hitsFirst.status === 200 && !hitsFirst.body?.errors
      ? hitsFirst
      : { status: 400, body: null as GqlBody | null };
  const opsAccount = gqlAccount(opsResponse);
  if (!opsAccount) return { ...empty, ...readStorage(storageResponse) };
  const hourly = asRows(opsAccount.hourly);
  const priorRows = asRows(opsAccount.prior);
  const todayRows = asRows(opsAccount.today);
  const reads = hourBars(hourly.map((row) => ({ hour: hourOf(row), value: actionType(row.dimensions?.actionType) === "read" ? num(row.sum?.requests) : 0 })), end);
  const writes = hourBars(hourly.map((row) => ({ hour: hourOf(row), value: actionType(row.dimensions?.actionType) === "write" ? num(row.sum?.requests) : 0 })), end);
  const deletes = hourBars(hourly.map((row) => ({ hour: hourOf(row), value: actionType(row.dimensions?.actionType) === "delete" ? num(row.sum?.requests) : 0 })), end);
  const lists = hourBars(hourly.map((row) => ({ hour: hourOf(row), value: actionType(row.dimensions?.actionType) === "list" ? num(row.sum?.requests) : 0 })), end);
  const failedAccount = gqlAccount(failedResponse);
  const hitsAccount = gqlAccount(hitsResponse);
  const failedRows = failedAccount ? asRows(failedAccount.failed) : [];
  const failedPriorRows = failedAccount ? asRows(failedAccount.failedPrior) : [];
  const failedPoints = failedRows
    .filter((row) => isFailedStatus(row.dimensions?.status ?? row.dimensions?.actionStatus))
    .map((row) => ({ hour: hourOf(row), value: num(row.sum?.requests) }));
  const failedBars = failedAccount ? hourBars(failedPoints, end) : null;
  const failedTotal = failedBars ? failedBars.reduce((sum, value) => sum + value, 0) : null;
  const failedPrior = failedAccount
    ? failedPriorRows.filter((row) => isFailedStatus(row.dimensions?.status ?? row.dimensions?.actionStatus)).reduce((sum, row) => sum + num(row.sum?.requests), 0)
    : null;
  const latestFailed = dominantFailed(failedRows);
  const hit = readHit(asRows(hitsAccount?.hits), asRows(hitsAccount?.hitsPrior), opsAccount.latency, end);
  return {
    ...readStorage(storageResponse),
    ops24h: { reads, writes, deletes, lists, failed: failedBars },
    opsToday: sumOps(todayRows),
    opsPrior: sumOps(priorRows),
    failures24h:
      failedTotal == null
        ? null
        : { total: failedTotal, bars: failedBars ?? Array(HOURS).fill(0), prior: failedPrior, latest: latestFailed },
    readHit24h: hit,
  };
}

function readStorage(response: { status: number; body: GqlBody | null }): {
  keyCount: number | null;
  byteCount: number | null;
  accountKeyCount: number | null;
  accountByteCount: number | null;
} {
  const account = gqlAccount(response);
  if (!account) return { keyCount: null, byteCount: null, accountKeyCount: null, accountByteCount: null };
  const latest = latestStorage(asRows(account.storage));
  const accountLatest = accountStorage(asRows(account.accountStorage));
  return {
    keyCount: finiteOrNull(latest?.max?.keyCount),
    byteCount: finiteOrNull(latest?.max?.byteCount),
    accountKeyCount: accountLatest.keyCount,
    accountByteCount: accountLatest.byteCount,
  };
}

function latestStorage(rows: GqlRow[]): GqlRow | null {
  const dated = rows
    .map((row) => ({ row, ms: Date.parse(row.dimensions?.date ?? "") }))
    .filter((row) => Number.isFinite(row.ms))
    .sort((a, b) => b.ms - a.ms);
  return dated[0]?.row ?? rows[0] ?? null;
}

function accountStorage(rows: GqlRow[]): { keyCount: number | null; byteCount: number | null } {
  if (rows.length === 0) return { keyCount: null, byteCount: null };
  const latest = new Map<string, { ms: number; keys: number; bytes: number }>();
  for (const row of rows) {
    const id = typeof row.dimensions?.namespaceId === "string" && row.dimensions.namespaceId ? row.dimensions.namespaceId : "_";
    const ms = Date.parse(row.dimensions?.date ?? "");
    if (!Number.isFinite(ms)) continue;
    const current = latest.get(id);
    if (current && current.ms >= ms) continue;
    latest.set(id, { ms, keys: num(row.max?.keyCount), bytes: num(row.max?.byteCount) });
  }
  if (latest.size === 0) return { keyCount: null, byteCount: null };
  let keys = 0;
  let bytes = 0;
  for (const row of latest.values()) {
    keys += row.keys;
    bytes += row.bytes;
  }
  return { keyCount: keys, byteCount: bytes };
}

function readHit(rows: GqlRow[], priorRows: GqlRow[], latencyRows: GqlRow[] | undefined, end: Date): KvHealth["readHit24h"] {
  const classified = rows
    .map((row) => ({ hour: hourOf(row), hot: isHotCache(row.dimensions?.cacheStatus), value: num(row.sum?.requests) }))
    .filter((row) => row.hot != null);
  const latency = finiteOrNull(asRows(latencyRows)[0]?.quantiles?.latencyMsP50);
  if (classified.length === 0) {
    return latency == null ? null : { rate: null, bars: [], prior: null, latencyMs: latency };
  }
  const hotBars = hourBars(
    classified.filter((row) => row.hot).map((row) => ({ hour: row.hour, value: row.value })),
    end,
  );
  const totalBars = hourBars(
    classified.map((row) => ({ hour: row.hour, value: row.value })),
    end,
  );
  const hot = hotBars.reduce((sum, value) => sum + value, 0);
  const total = totalBars.reduce((sum, value) => sum + value, 0);
  const bars = totalBars.map((value, index) => (value > 0 ? hotBars[index] / value : 0));
  const priorClassified = priorRows
    .map((row) => ({ hot: isHotCache(row.dimensions?.cacheStatus), value: num(row.sum?.requests) }))
    .filter((row) => row.hot != null);
  const priorHot = priorClassified.filter((row) => row.hot).reduce((sum, row) => sum + row.value, 0);
  const priorTotal = priorClassified.reduce((sum, row) => sum + row.value, 0);
  if (total <= 0) return latency == null ? null : { rate: null, bars: [], prior: null, latencyMs: latency };
  return {
    rate: hot / total,
    bars,
    prior: priorTotal > 0 ? priorHot / priorTotal : null,
    latencyMs: latency,
  };
}

function sumOps(rows: GqlRow[]): { reads: number; writes: number; deletes: number; lists: number } {
  const next = { reads: 0, writes: 0, deletes: 0, lists: 0 };
  for (const row of rows) {
    const action = actionType(row.dimensions?.actionType);
    if (!action) continue;
    next[`${action}s` as "reads" | "writes" | "deletes" | "lists"] += num(row.sum?.requests);
  }
  return next;
}

function dominantFailed(rows: GqlRow[]): string | null {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const status = row.dimensions?.status ?? row.dimensions?.actionStatus;
    if (!isFailedStatus(status) || typeof status !== "string") continue;
    counts.set(status, (counts.get(status) ?? 0) + num(row.sum?.requests));
  }
  let best: string | null = null;
  let max = 0;
  for (const [status, count] of counts) {
    if (count > max) {
      best = status;
      max = count;
    }
  }
  return best;
}

function gqlAccount(response: { status: number; body: GqlBody | null }) {
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || response.body?.errors || !account) return null;
  return account;
}

function hourOf(row: GqlRow): string {
  return row.dimensions?.datetimeHour ?? row.dimensions?.datetime ?? row.dimensions?.date ?? "";
}

function isoOrNull(value: unknown): string | null {
  return typeof value === "string" && value && !Number.isNaN(Date.parse(value)) ? value : null;
}

function asRows(value: GqlRow[] | undefined): GqlRow[] {
  return Array.isArray(value) ? value : [];
}

function num(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function finiteOrNull(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
