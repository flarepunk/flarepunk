import { cfGet, cfStatus } from "../cf.ts";
import { accountJson } from "../cf-account.ts";
import type { Env } from "../env.ts";
import { dataError, openBound } from "./helpers.ts";

const HOURS = 24;
const TIME_TRAVEL_DAYS = 30;
const ID = /^[A-Za-z0-9_-]+$/;

export type D1Replication = "auto" | "disabled";

export type D1Health = {
  name: string;
  id: string;
  createdAt: string | null;
  sizeBytes: number | null;
  tables: number | null;
  accountSizeBytes: number | null;
  accountDatabases: number | null;
  region: string | null;
  jurisdiction: string | null;
  replication: D1Replication | null;
  queries24h: { reads: number[]; writes: number[]; rowsRead: number[]; rowsWritten: number[] } | null;
  rows: { readToday: number; writtenToday: number } | null;
  queriesToday: number | null;
  queriesPrior: number | null;
  errors24h: { total: number; bars: number[]; latest: string | null } | null;
  slow24h: { count: number; bars: number[]; slowest: { sql: string; ms: number } | null } | null;
  latency24h: { p50: number | null; p95: number | null; p99: number | null; bars: { p50: number[]; p95: number[]; p99: number[] } } | null;
  timeTravelDays: number;
  earliestRestoreAt: string | null;
};

type D1Row = {
  name?: string;
  uuid?: string;
  created_at?: string;
  file_size?: number;
  num_tables?: number;
  running_in_region?: string | null;
  jurisdiction?: string | null;
  read_replication?: { mode?: string };
};

type GqlRow = {
  sum?: { readQueries?: number; writeQueries?: number; rowsRead?: number; rowsWritten?: number };
  avg?: { queryDurationMs?: number; queryBatchTimeMs?: number };
  quantiles?: {
    queryBatchTimeMsP50?: number;
    queryBatchTimeMsP90?: number;
    queryBatchTimeMsP95?: number;
    queryBatchTimeMsP99?: number;
  };
  count?: number;
  dimensions?: { datetimeHour?: string; query?: string };
};

type GqlBody = {
  errors?: unknown[];
  data?: {
    viewer?: {
      accounts?: {
        hourly?: GqlRow[];
        prior?: GqlRow[];
        today?: GqlRow[];
        queries?: GqlRow[];
        latencyHourly?: GqlRow[];
        latencyTotals?: GqlRow[];
      }[];
    };
  };
};

export function databaseId(value: unknown): string | null {
  if (typeof value !== "string" || !ID.test(value) || value.includes("/") || value.includes("?")) return null;
  return value;
}

export function replicationMode(value: unknown): D1Replication | null {
  return value === "auto" || value === "disabled" ? value : null;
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

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : request.method === "GET" ? "health" : "";
  const id = databaseId(body.id) ?? databaseId(new URL(request.url).searchParams.get("id"));
  if (!action || !id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openBound(request, env, "d1", id);
  if (open instanceof Response) return open;
  try {
    if (action === "health") return Response.json(await readHealth(open.token, open.accountId, open.resource));
    if (action === "replication") {
      const mode = replicationMode(body.mode);
      if (!mode) return Response.json({ error: "invalid_input" }, { status: 400 });
      const result = await accountJson<D1Row>(
        open.token,
        "PUT",
        `/accounts/${open.accountId}/d1/database/${encodeURIComponent(id)}`,
        { read_replication: { mode } },
        "d1_write_unauthorized",
      );
      return Response.json({ mode: replicationMode(result?.read_replication?.mode) ?? mode });
    }
    if (action === "bookmark") {
      const timestamp = typeof body.timestamp === "string" ? body.timestamp : "";
      return Response.json(await readBookmark(open.token, open.accountId, id, timestamp));
    }
    if (action === "restore") {
      const timestamp = typeof body.timestamp === "string" ? body.timestamp.trim() : "";
      const bookmark = typeof body.bookmark === "string" ? body.bookmark.trim() : "";
      if (!timestamp && !bookmark) return Response.json({ error: "invalid_input" }, { status: 400 });
      const payload = bookmark ? { bookmark } : { timestamp };
      const result = await accountJson<{ bookmark?: string; previous_bookmark?: string; message?: string }>(
        open.token,
        "POST",
        `/accounts/${open.accountId}/d1/database/${encodeURIComponent(id)}/time_travel/restore`,
        payload,
        "d1_write_unauthorized",
      );
      return Response.json({
        bookmark: result?.bookmark ?? null,
        previousBookmark: result?.previous_bookmark ?? null,
        message: result?.message ?? null,
      });
    }
    return Response.json({ error: "invalid_input" }, { status: 400 });
  } catch (error) {
    return dataError(error, action === "health" || action === "bookmark" ? "d1_unauthorized" : "d1_write_unauthorized");
  }
}

async function readHealth(token: string, accountId: string, resource: { id: string; name: string }): Promise<D1Health> {
  const [meta, account, metrics] = await Promise.all([
    readDatabase(token, accountId, resource),
    readAccountStorage(token, accountId),
    readMetrics(token, accountId, resource.id),
  ]);
  const createdAt = isoOrNull(meta.created_at);
  const earliest = earliestRestore(createdAt);
  return {
    name: meta.name || resource.name,
    id: resource.id,
    createdAt,
    sizeBytes: typeof meta.file_size === "number" ? meta.file_size : null,
    tables: typeof meta.num_tables === "number" ? meta.num_tables : null,
    accountSizeBytes: account.sizeBytes,
    accountDatabases: account.count,
    region: regionOf(meta.running_in_region),
    jurisdiction: typeof meta.jurisdiction === "string" && meta.jurisdiction ? meta.jurisdiction : null,
    replication: replicationMode(meta.read_replication?.mode),
    queries24h: metrics.queries24h,
    rows: metrics.rows,
    queriesToday: metrics.queriesToday,
    queriesPrior: metrics.queriesPrior,
    errors24h: null,
    slow24h: metrics.slow24h,
    latency24h: metrics.latency24h,
    timeTravelDays: TIME_TRAVEL_DAYS,
    earliestRestoreAt: earliest,
  };
}

async function readDatabase(token: string, accountId: string, resource: { id: string; name: string }): Promise<D1Row> {
  const body = await cfGet<{ result?: D1Row }>(token, `/accounts/${accountId}/d1/database/${encodeURIComponent(resource.id)}`);
  return body.result ?? { name: resource.name, uuid: resource.id };
}

async function readAccountStorage(token: string, accountId: string): Promise<{ sizeBytes: number | null; count: number | null }> {
  try {
    let page = 1;
    let size = 0;
    let count = 0;
    for (let i = 0; i < 5; i += 1) {
      const body = await cfGet<{ result?: D1Row[]; result_info?: { total_count?: number; total_pages?: number } }>(
        token,
        `/accounts/${accountId}/d1/database?per_page=100&page=${page}`,
      );
      const rows = Array.isArray(body.result) ? body.result : [];
      count += rows.length;
      for (const row of rows) {
        if (typeof row.file_size === "number") size += row.file_size;
      }
      if (typeof body.result_info?.total_count === "number") count = body.result_info.total_count;
      if (rows.length < 100) break;
      page += 1;
    }
    return { sizeBytes: size, count };
  } catch {
    return { sizeBytes: null, count: null };
  }
}

async function readMetrics(token: string, accountId: string, id: string): Promise<{
  queries24h: D1Health["queries24h"];
  rows: D1Health["rows"];
  queriesToday: number | null;
  queriesPrior: number | null;
  slow24h: D1Health["slow24h"];
  latency24h: D1Health["latency24h"];
}> {
  const empty = { queries24h: null, rows: null, queriesToday: null, queriesPrior: null, slow24h: null, latency24h: null };
  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3_600_000);
  const prior = new Date(end.getTime() - 2 * HOURS * 3_600_000);
  const today = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  const safe = id.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const variables = {
    account: accountId,
    start: start.toISOString(),
    end: end.toISOString(),
    prior: prior.toISOString(),
    today: today.toISOString(),
  };
  const analytics = `query D1Analytics($account: string!, $start: Time!, $end: Time!, $prior: Time!, $today: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      hourly: d1AnalyticsAdaptiveGroups(limit: 1000, filter: { datetimeHour_geq: $start, datetimeHour_leq: $end, databaseId: "${safe}" }) {
        sum { readQueries writeQueries rowsRead rowsWritten }
        dimensions { datetimeHour }
      }
      prior: d1AnalyticsAdaptiveGroups(limit: 100, filter: { datetimeHour_geq: $prior, datetimeHour_leq: $start, databaseId: "${safe}" }) {
        sum { readQueries writeQueries }
      }
      today: d1AnalyticsAdaptiveGroups(limit: 100, filter: { datetimeHour_geq: $today, datetimeHour_leq: $end, databaseId: "${safe}" }) {
        sum { readQueries writeQueries rowsRead rowsWritten }
      }
    } }
  }`;
  const insights = `query D1Insights($account: string!, $start: Time!, $end: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      queries: d1QueriesAdaptiveGroups(limit: 50, filter: { datetimeHour_geq: $start, datetimeHour_leq: $end, databaseId: "${safe}" }, orderBy: [avg_queryDurationMs_DESC]) {
        avg { queryDurationMs }
        count
        dimensions { query }
      }
    } }
  }`;
  const latency = `query D1Latency($account: string!, $start: Time!, $end: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      latencyHourly: d1AnalyticsAdaptiveGroups(limit: 1000, filter: { datetimeHour_geq: $start, datetimeHour_leq: $end, databaseId: "${safe}" }) {
        quantiles { queryBatchTimeMsP50 queryBatchTimeMsP95 queryBatchTimeMsP99 }
        dimensions { datetimeHour }
      }
      latencyTotals: d1AnalyticsAdaptiveGroups(limit: 100, filter: { datetimeHour_geq: $start, datetimeHour_leq: $end, databaseId: "${safe}" }) {
        quantiles { queryBatchTimeMsP50 queryBatchTimeMsP95 queryBatchTimeMsP99 }
      }
    } }
  }`;
  const latencyVars = { account: accountId, start: start.toISOString(), end: end.toISOString() };
  const [response, insightResponse, latencyFirst] = await Promise.all([
    cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: analytics, variables })),
    cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: insights, variables: { account: accountId, start: start.toISOString(), end: end.toISOString() } })),
    cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: latency, variables: latencyVars })),
  ]);
  const latencyFallback = `query D1LatencyFallback($account: string!, $start: Time!, $end: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      latencyHourly: d1AnalyticsAdaptiveGroups(limit: 1000, filter: { datetimeHour_geq: $start, datetimeHour_leq: $end, databaseId: "${safe}" }) {
        avg { queryBatchTimeMs }
        quantiles { queryBatchTimeMsP90 }
        dimensions { datetimeHour }
      }
      latencyTotals: d1AnalyticsAdaptiveGroups(limit: 100, filter: { datetimeHour_geq: $start, datetimeHour_leq: $end, databaseId: "${safe}" }) {
        avg { queryBatchTimeMs }
        quantiles { queryBatchTimeMsP90 }
      }
    } }
  }`;
  const latencyResponse =
    latencyFirst.status === 200 && !latencyFirst.body?.errors
      ? latencyFirst
      : await cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query: latencyFallback, variables: latencyVars }));
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || response.body?.errors || !account) return empty;
  const hourly = asRows(account.hourly);
  const priorRows = asRows(account.prior);
  const todayRows = asRows(account.today);
  const queryRows = insightResponse.status === 200 && !insightResponse.body?.errors ? asRows(insightResponse.body?.data?.viewer?.accounts?.[0]?.queries) : [];
  const reads = hourBars(
    hourly.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.sum?.readQueries) })),
    end,
  );
  const writes = hourBars(
    hourly.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.sum?.writeQueries) })),
    end,
  );
  const rowsRead = hourBars(
    hourly.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.sum?.rowsRead) })),
    end,
  );
  const rowsWritten = hourBars(
    hourly.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.sum?.rowsWritten) })),
    end,
  );
  const slow = queryRows
    .map((row) => ({
      sql: typeof row.dimensions?.query === "string" ? row.dimensions.query : "",
      ms: num(row.avg?.queryDurationMs),
      count: num(row.count),
    }))
    .filter((row) => row.sql);
  const slowOver = slow.filter((row) => row.ms >= 100);
  const slowest = [...slow].sort((a, b) => b.ms - a.ms)[0] ?? null;
  return {
    queries24h: { reads, writes, rowsRead, rowsWritten },
    rows: {
      readToday: sumField(todayRows, (row) => row.sum?.rowsRead),
      writtenToday: sumField(todayRows, (row) => row.sum?.rowsWritten),
    },
    queriesToday: sumField(hourly, (row) => (row.sum?.readQueries ?? 0) + (row.sum?.writeQueries ?? 0)),
    queriesPrior: sumField(priorRows, (row) => (row.sum?.readQueries ?? 0) + (row.sum?.writeQueries ?? 0)),
    slow24h:
      slow.length === 0
        ? { count: 0, bars: Array(HOURS).fill(0), slowest: null }
        : {
            count: slowOver.reduce((sum, row) => sum + Math.max(1, row.count), 0),
            bars: sparkFromCounts(slowOver.map((row) => Math.max(1, row.count))),
            slowest: slowest ? { sql: slowest.sql, ms: slowest.ms } : null,
          },
    latency24h: readLatencyPayload(latencyResponse, end),
  };
}

function readLatencyPayload(response: { status: number; body: GqlBody | null }, end: Date): D1Health["latency24h"] {
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || response.body?.errors || !account) return null;
  const hourly = asRows(account.latencyHourly);
  const totals = asRows(account.latencyTotals);
  const p50Bars = hourMaxBars(
    hourly.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.quantiles?.queryBatchTimeMsP50) })),
    end,
  );
  const p95Bars = hourMaxBars(
    hourly.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.quantiles?.queryBatchTimeMsP95) })),
    end,
  );
  const p99Bars = hourMaxBars(
    hourly.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.quantiles?.queryBatchTimeMsP99) })),
    end,
  );
  const total = totals[0];
  const p90 = finiteOrNull(total?.quantiles?.queryBatchTimeMsP90);
  const avg = finiteOrNull(total?.avg?.queryBatchTimeMs);
  const p50BarsResolved =
    p50Bars.some((value) => value > 0) ? p50Bars : hourMaxBars(
      hourly.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.avg?.queryBatchTimeMs) })),
      end,
    );
  const p95BarsResolved =
    p95Bars.some((value) => value > 0) ? p95Bars : hourMaxBars(
      hourly.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.quantiles?.queryBatchTimeMsP90) })),
      end,
    );
  const p99BarsResolved = p99Bars.some((value) => value > 0) ? p99Bars : p95BarsResolved;
  return {
    p50: finiteOrNull(total?.quantiles?.queryBatchTimeMsP50) ?? avg ?? maxBar(p50BarsResolved),
    p95: finiteOrNull(total?.quantiles?.queryBatchTimeMsP95) ?? p90 ?? maxBar(p95BarsResolved),
    p99: finiteOrNull(total?.quantiles?.queryBatchTimeMsP99) ?? p90 ?? maxBar(p99BarsResolved),
    bars: { p50: p50BarsResolved, p95: p95BarsResolved, p99: p99BarsResolved },
  };
}

function hourMaxBars(points: { hour: string; value: number }[], end: Date): number[] {
  const bars = Array(HOURS).fill(0) as number[];
  const endHour = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate(), end.getUTCHours());
  for (const point of points) {
    const ms = Date.parse(point.hour);
    if (Number.isNaN(ms) || !Number.isFinite(point.value)) continue;
    const at = new Date(ms);
    const index = HOURS - 1 - Math.floor((endHour - Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), at.getUTCHours())) / 3_600_000);
    if (index < 0 || index >= HOURS) continue;
    bars[index] = Math.max(bars[index], point.value);
  }
  return bars;
}

function finiteOrNull(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function maxBar(values: number[]): number | null {
  const max = Math.max(0, ...values);
  return max > 0 ? max : null;
}

async function readBookmark(token: string, accountId: string, id: string, timestamp: string): Promise<{ bookmark: string | null; timestamp: string | null }> {
  const query = timestamp ? `?timestamp=${encodeURIComponent(timestamp)}` : "";
  const body = await cfGet<{ result?: { bookmark?: string; timestamp?: string } }>(
    token,
    `/accounts/${accountId}/d1/database/${encodeURIComponent(id)}/time_travel/bookmark${query}`,
  );
  return {
    bookmark: typeof body.result?.bookmark === "string" ? body.result.bookmark : null,
    timestamp: typeof body.result?.timestamp === "string" ? body.result.timestamp : timestamp || null,
  };
}

function earliestRestore(createdAt: string | null): string {
  const floor = Date.now() - TIME_TRAVEL_DAYS * 24 * 60 * 60 * 1000;
  const created = createdAt ? Date.parse(createdAt) : NaN;
  const at = Number.isFinite(created) ? Math.max(created, floor) : floor;
  return new Date(at).toISOString();
}

function regionOf(value: string | null | undefined): string | null {
  const region = typeof value === "string" ? value.trim() : "";
  return region || null;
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

function sumField(rows: GqlRow[], read: (row: GqlRow) => number | undefined): number {
  return rows.reduce((sum, row) => sum + num(read(row)), 0);
}

function sparkFromCounts(values: number[]): number[] {
  const bars = Array(HOURS).fill(0) as number[];
  if (values.length === 0) return bars;
  const step = Math.max(1, Math.floor(HOURS / values.length));
  values.slice(0, HOURS).forEach((value, index) => {
    bars[Math.min(HOURS - 1, index * step)] = value;
  });
  return bars;
}
