import { cfGet, cfStatus } from "../cf.ts";
import type { Env } from "../env.ts";
import { indexName } from "../vectorize.ts";
import { dataError, openBound } from "./helpers.ts";

const HOURS = 24;

export type Percentile = "p50" | "p75" | "p95";
export type StatusClass = "ok" | "client" | "server" | "other";

export type VectorHealth = {
  name: string;
  id: string;
  description: string | null;
  dimensions: number | null;
  metric: string | null;
  preset: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
  vectorCount: number | null;
  processedUpTo: string | null;
  storage: { vectors: number | null; storedDimensions: number | null; bars: number[] } | null;
  queries24h: {
    ok: number[];
    client: number[];
    server: number[];
    total: number;
    prior: number | null;
    servedVectors: number;
    queriedDimensions: number;
  } | null;
  writes24h: { ops: number[]; total: number; added: number; deleted: number; failed: number } | null;
  errors24h: {
    client: { total: number; bars: number[]; prior: number | null };
    server: { total: number; bars: number[]; prior: number | null };
  } | null;
  latency24h: {
    p50: number | null;
    p75: number | null;
    p95: number | null;
    bars: Record<Percentile, (number | null)[]>;
  } | null;
};

type IndexRow = {
  name?: string;
  description?: string;
  created_on?: string;
  modified_on?: string;
  config?: { dimensions?: number; metric?: string; preset?: string };
};

type InfoRow = { dimensions?: number; vectorCount?: number; processedUpToDatetime?: string; processedUpToMutation?: string };

type GqlRow = {
  count?: number;
  sum?: { servedVectorCount?: number; queriedVectorDimensions?: number; addedVectorCount?: number; deletedVectorCount?: number };
  max?: { vectorCount?: number; storedVectorDimensions?: number };
  quantiles?: { requestDurationMsP50?: number; requestDurationMsP75?: number; requestDurationMsP95?: number };
  dimensions?: { datetimeHour?: string; requestStatus?: string };
};

type GqlBody = {
  errors?: unknown[];
  data?: { viewer?: { accounts?: Record<string, GqlRow[] | undefined>[] } };
};

export function vectorIndexId(value: unknown): string | null {
  return indexName(value);
}

export function statusClass(value: unknown): StatusClass {
  if (typeof value !== "string") return "other";
  const next = value.trim().toLowerCase();
  if (next.startsWith("2")) return "ok";
  if (next.startsWith("4")) return "client";
  if (next.startsWith("5")) return "server";
  return "other";
}

export function hourIndex(hour: string, end: Date): number {
  const ms = Date.parse(hour);
  if (Number.isNaN(ms)) return -1;
  const endHour = Math.floor(end.getTime() / 3_600_000);
  const index = HOURS - 1 - (endHour - Math.floor(ms / 3_600_000));
  return index >= 0 && index < HOURS ? index : -1;
}

export function hourBars(points: { hour: string; value: number }[], end: Date): number[] {
  const bars = Array(HOURS).fill(0) as number[];
  for (const point of points) {
    const index = hourIndex(point.hour, end);
    if (index < 0) continue;
    bars[index] += Number.isFinite(point.value) ? point.value : 0;
  }
  return bars;
}

export function latencyBars(rows: { hour: string; value: number | null }[], end: Date): (number | null)[] {
  const bars = Array(HOURS).fill(null) as (number | null)[];
  for (const row of rows) {
    const index = hourIndex(row.hour, end);
    if (index < 0 || row.value == null || !Number.isFinite(row.value)) continue;
    bars[index] = row.value;
  }
  return bars;
}

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : request.method === "GET" ? "health" : "";
  const id = vectorIndexId(body.id) ?? vectorIndexId(new URL(request.url).searchParams.get("id"));
  if (!action || !id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openBound(request, env, "vectorize", id);
  if (open instanceof Response) return open;
  try {
    if (action === "health") return Response.json(await readHealth(open.token, open.accountId, open.resource));
    return Response.json({ error: "invalid_input" }, { status: 400 });
  } catch (error) {
    return dataError(error, "vectorize_unauthorized");
  }
}

async function readHealth(token: string, accountId: string, resource: { id: string; name: string }): Promise<VectorHealth> {
  const base = `/accounts/${encodeURIComponent(accountId)}/vectorize/v2/indexes/${encodeURIComponent(resource.id)}`;
  const [index, info, metrics] = await Promise.all([
    cfGet<{ result?: IndexRow }>(token, base).then((row) => row.result ?? null),
    cfGet<{ result?: InfoRow }>(token, `${base}/info`)
      .then((row) => row.result ?? null)
      .catch(() => null),
    readMetrics(token, accountId, resource.id),
  ]);
  return {
    name: (index?.name && String(index.name)) || resource.name,
    id: resource.id,
    description: index?.description || null,
    dimensions: finiteOrNull(index?.config?.dimensions) ?? finiteOrNull(info?.dimensions),
    metric: typeof index?.config?.metric === "string" ? index.config.metric : null,
    preset: typeof index?.config?.preset === "string" ? index.config.preset : null,
    createdAt: isoOrNull(index?.created_on),
    modifiedAt: isoOrNull(index?.modified_on),
    vectorCount: finiteOrNull(info?.vectorCount),
    processedUpTo: isoOrNull(info?.processedUpToDatetime),
    ...metrics,
  };
}

async function readMetrics(
  token: string,
  accountId: string,
  id: string,
): Promise<Pick<VectorHealth, "storage" | "queries24h" | "writes24h" | "errors24h" | "latency24h">> {
  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3_600_000);
  const prior = new Date(end.getTime() - 2 * HOURS * 3_600_000);
  const safe = id.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const variables = { account: accountId, start: start.toISOString(), end: end.toISOString(), prior: prior.toISOString() };
  const window = `datetime_geq: $start, datetime_leq: $end, indexName: "${safe}"`;
  const priorWindow = `datetime_geq: $prior, datetime_lt: $start, indexName: "${safe}"`;
  const head = "($account: string!, $start: Time!, $end: Time!, $prior: Time!)";
  const queriesQuery = `query VectorQueries${head} {
    viewer { accounts(filter: { accountTag: $account }) {
      hourly: vectorizeV2QueriesAdaptiveGroups(limit: 10000, filter: { ${window} }) {
        count
        sum { servedVectorCount queriedVectorDimensions }
        dimensions { datetimeHour requestStatus }
      }
      prior: vectorizeV2QueriesAdaptiveGroups(limit: 100, filter: { ${priorWindow} }) {
        count
        dimensions { requestStatus }
      }
    } }
  }`;
  const latencyQuery = `query VectorLatency${head} {
    viewer { accounts(filter: { accountTag: $account }) {
      total: vectorizeV2QueriesAdaptiveGroups(limit: 1, filter: { ${window} }) {
        count
        quantiles { requestDurationMsP50 requestDurationMsP75 requestDurationMsP95 }
      }
      hourly: vectorizeV2QueriesAdaptiveGroups(limit: 100, filter: { ${window} }) {
        count
        quantiles { requestDurationMsP50 requestDurationMsP75 requestDurationMsP95 }
        dimensions { datetimeHour }
      }
    } }
  }`;
  const writesQuery = `query VectorWrites($account: string!, $start: Time!, $end: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      hourly: vectorizeV2WritesAdaptiveGroups(limit: 10000, filter: { ${window} }) {
        count
        sum { addedVectorCount deletedVectorCount }
        dimensions { datetimeHour requestStatus }
      }
    } }
  }`;
  const storageQuery = `query VectorStorage($account: string!, $start: Time!, $end: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      hourly: vectorizeV2StorageAdaptiveGroups(limit: 100, filter: { ${window} }, orderBy: [datetimeHour_DESC]) {
        max { vectorCount storedVectorDimensions }
        dimensions { datetimeHour }
      }
    } }
  }`;
  const short = { account: accountId, start: variables.start, end: variables.end };
  const [queries, latency, writes, storage] = await Promise.all([
    gql(token, queriesQuery, variables),
    gql(token, latencyQuery, variables),
    gql(token, writesQuery, short),
    gql(token, storageQuery, short),
  ]);
  return {
    ...readQueries(queries, end),
    latency24h: readLatency(latency, end),
    writes24h: readWrites(writes, end),
    storage: readStorage(storage, end),
  };
}

async function gql(token: string, query: string, variables: Record<string, string>): Promise<Record<string, GqlRow[] | undefined> | null> {
  try {
    const response = await cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query, variables }));
    const account = response.body?.data?.viewer?.accounts?.[0];
    if (response.status !== 200 || response.body?.errors?.length || !account) return null;
    return account;
  } catch {
    return null;
  }
}

export function readQueries(
  account: Record<string, GqlRow[] | undefined> | null,
  end: Date,
): Pick<VectorHealth, "queries24h" | "errors24h"> {
  if (!account) return { queries24h: null, errors24h: null };
  const rows = asRows(account.hourly);
  const priorRows = asRows(account.prior);
  const byClass = (kind: StatusClass | "okish") =>
    hourBars(
      rows
        .filter((row) => {
          const status = statusClass(row.dimensions?.requestStatus);
          return kind === "okish" ? status === "ok" || status === "other" : status === kind;
        })
        .map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.count) })),
      end,
    );
  const ok = byClass("okish");
  const client = byClass("client");
  const server = byClass("server");
  const total = [...ok, ...client, ...server].reduce((sum, value) => sum + value, 0);
  const priorCount = (kind?: StatusClass) =>
    priorRows.filter((row) => !kind || statusClass(row.dimensions?.requestStatus) === kind).reduce((sum, row) => sum + num(row.count), 0);
  const hasPrior = Array.isArray(account.prior);
  const okRows = rows.filter((row) => statusClass(row.dimensions?.requestStatus) === "ok");
  return {
    queries24h: {
      ok,
      client,
      server,
      total,
      prior: hasPrior ? priorCount() : null,
      servedVectors: okRows.reduce((sum, row) => sum + num(row.sum?.servedVectorCount), 0),
      queriedDimensions: okRows.reduce((sum, row) => sum + num(row.sum?.queriedVectorDimensions), 0),
    },
    errors24h: {
      client: { total: sumOf(client), bars: client, prior: hasPrior ? priorCount("client") : null },
      server: { total: sumOf(server), bars: server, prior: hasPrior ? priorCount("server") : null },
    },
  };
}

export function readLatency(account: Record<string, GqlRow[] | undefined> | null, end: Date): VectorHealth["latency24h"] {
  if (!account) return null;
  const total = asRows(account.total).find((row) => num(row.count) > 0) ?? null;
  const hourly = asRows(account.hourly).filter((row) => num(row.count) > 0);
  const pick = (row: GqlRow | null, key: Percentile) => {
    const quantiles = row?.quantiles;
    const value = key === "p50" ? quantiles?.requestDurationMsP50 : key === "p75" ? quantiles?.requestDurationMsP75 : quantiles?.requestDurationMsP95;
    return finiteOrNull(value);
  };
  const bars = (key: Percentile) => latencyBars(hourly.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: pick(row, key) })), end);
  return {
    p50: pick(total, "p50"),
    p75: pick(total, "p75"),
    p95: pick(total, "p95"),
    bars: { p50: bars("p50"), p75: bars("p75"), p95: bars("p95") },
  };
}

export function readWrites(account: Record<string, GqlRow[] | undefined> | null, end: Date): VectorHealth["writes24h"] {
  if (!account) return null;
  const rows = asRows(account.hourly);
  const ops = hourBars(
    rows.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.count) })),
    end,
  );
  const ok = rows.filter((row) => statusClass(row.dimensions?.requestStatus) === "ok");
  return {
    ops,
    total: sumOf(ops),
    added: ok.reduce((sum, row) => sum + num(row.sum?.addedVectorCount), 0),
    deleted: ok.reduce((sum, row) => sum + num(row.sum?.deletedVectorCount), 0),
    failed: rows
      .filter((row) => {
        const status = statusClass(row.dimensions?.requestStatus);
        return status === "client" || status === "server";
      })
      .reduce((sum, row) => sum + num(row.count), 0),
  };
}

export function readStorage(account: Record<string, GqlRow[] | undefined> | null, end: Date): VectorHealth["storage"] {
  if (!account) return null;
  const rows = asRows(account.hourly)
    .map((row) => ({ row, ms: Date.parse(row.dimensions?.datetimeHour ?? "") }))
    .filter((row) => Number.isFinite(row.ms))
    .sort((a, b) => b.ms - a.ms);
  const latest = rows[0]?.row ?? null;
  const bars = Array(HOURS).fill(0) as number[];
  for (const { row } of rows) {
    const index = hourIndex(row.dimensions?.datetimeHour ?? "", end);
    if (index >= 0) bars[index] = Math.max(bars[index], num(row.max?.vectorCount));
  }
  return {
    vectors: finiteOrNull(latest?.max?.vectorCount),
    storedDimensions: finiteOrNull(latest?.max?.storedVectorDimensions),
    bars,
  };
}

function sumOf(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0);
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
