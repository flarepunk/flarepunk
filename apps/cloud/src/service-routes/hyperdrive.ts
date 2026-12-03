import { accountJson } from "../cf-account.ts";
import { cfStatus } from "../cf.ts";
import type { Env } from "../env.ts";
import { dataError, openBound } from "./helpers.ts";

const HOURS = 24;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const DENIED = "hyperdrive_unauthorized";

export type CacheClass = "hit" | "miss" | "uncached";

export type HyperdriveConfig = {
  name: string;
  id: string;
  createdAt: string | null;
  modifiedAt: string | null;
  origin: {
    kind: "public" | "access" | "vpc" | "unknown";
    scheme: string | null;
    host: string | null;
    port: number | null;
    database: string | null;
    user: string | null;
  };
  caching: { disabled: boolean; maxAge: number | null; staleWhileRevalidate: number | null };
  connectionLimit: number | null;
};

export type HyperdriveHealth = HyperdriveConfig & {
  queries24h: {
    hits: number[];
    misses: number[];
    uncached: number[];
    errors: number[];
    total: number;
    prior: number | null;
    resultBytes: number;
    hitRate: number | null;
  } | null;
  errors24h: { total: number; bars: number[]; prior: number | null } | null;
  latency24h: { queryMs: number | null; connectionMs: number | null; bars: (number | null)[] } | null;
  pool24h: {
    peakOpen: number;
    maxPool: number | null;
    avgOpen: number | null;
    peakWaiting: number;
    locations: number;
    bars: number[];
  } | null;
};

type ConfigRow = {
  id?: string;
  name?: string;
  created_on?: string;
  modified_on?: string;
  origin?: {
    scheme?: string;
    host?: string;
    port?: number;
    database?: string;
    user?: string;
    access_client_id?: string;
    service_id?: string;
  };
  caching?: { disabled?: boolean; max_age?: number; stale_while_revalidate?: number };
  origin_connection_limit?: number;
};

type GqlRow = {
  count?: number;
  sum?: { queryLatency?: number; connectionLatency?: number; resultBytes?: number };
  max?: { currentPoolSize?: number; maxPoolSize?: number; waitingClients?: number };
  avg?: { currentPoolSize?: number };
  dimensions?: { datetimeHour?: string; cacheStatus?: string; eventStatus?: string; coloCode?: string };
};

type Account = Record<string, GqlRow[] | undefined>;

type GqlBody = { errors?: unknown[]; data?: { viewer?: { accounts?: Account[] } } };

export function hyperdriveId(value: unknown): string | null {
  return typeof value === "string" && ID.test(value) ? value : null;
}

export function cacheClass(value: unknown): CacheClass {
  const next = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (next === "hit") return "hit";
  if (next === "miss") return "miss";
  return "uncached";
}

export function isError(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "error";
}

export function hourIndex(hour: string, end: Date): number {
  const ms = Date.parse(hour);
  if (Number.isNaN(ms)) return -1;
  const index = HOURS - 1 - (Math.floor(end.getTime() / 3_600_000) - Math.floor(ms / 3_600_000));
  return index >= 0 && index < HOURS ? index : -1;
}

export function shapeConfig(row: ConfigRow | null, fallback: { id: string; name: string }): HyperdriveConfig {
  const origin = row?.origin ?? {};
  const kind = origin.service_id ? "vpc" : origin.access_client_id ? "access" : origin.host ? "public" : "unknown";
  return {
    name: (typeof row?.name === "string" && row.name) || fallback.name,
    id: fallback.id,
    createdAt: isoOrNull(row?.created_on),
    modifiedAt: isoOrNull(row?.modified_on),
    origin: {
      kind,
      scheme: str(origin.scheme),
      host: str(origin.host),
      port: finiteOrNull(origin.port),
      database: str(origin.database),
      user: str(origin.user),
    },
    caching: {
      disabled: row?.caching?.disabled === true,
      maxAge: finiteOrNull(row?.caching?.max_age),
      staleWhileRevalidate: finiteOrNull(row?.caching?.stale_while_revalidate),
    },
    connectionLimit: finiteOrNull(row?.origin_connection_limit),
  };
}

// Whitelists the editable fields. Returns null when nothing valid was sent.
export function patchBody(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || !raw.name.trim() || raw.name.length > 128) return null;
    out.name = raw.name.trim();
  }
  if (raw.caching !== undefined) {
    const caching = raw.caching as Record<string, unknown> | null;
    if (!caching || typeof caching.disabled !== "boolean") return null;
    if (caching.disabled) out.caching = { disabled: true };
    else {
      const maxAge = intIn(caching.maxAge, 1, 3600);
      const swr = intIn(caching.staleWhileRevalidate, 0, 3600);
      if (maxAge == null || swr == null) return null;
      out.caching = { disabled: false, max_age: maxAge, stale_while_revalidate: swr };
    }
  }
  if (raw.connectionLimit !== undefined) {
    const limit = intIn(raw.connectionLimit, 5, 100);
    if (limit == null) return null;
    out.origin_connection_limit = limit;
  }
  if (raw.origin !== undefined) {
    const origin = raw.origin as Record<string, unknown> | null;
    if (!origin) return null;
    const host = typeof origin.host === "string" ? origin.host.trim() : "";
    const port = intIn(origin.port, 1, 65535);
    const database = typeof origin.database === "string" ? origin.database.trim() : "";
    const user = typeof origin.user === "string" ? origin.user.trim() : "";
    if (!host || /[\s/?#]/.test(host) || host.length > 253 || port == null || !database || !user) return null;
    const next: Record<string, unknown> = { host, port, database, user };
    if (typeof origin.scheme === "string" && ["postgres", "postgresql", "mysql"].includes(origin.scheme)) next.scheme = origin.scheme;
    if (typeof origin.password === "string" && origin.password) {
      if (origin.password.length > 2048) return null;
      next.password = origin.password;
    }
    out.origin = next;
  }
  return Object.keys(out).length ? out : null;
}

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : request.method === "GET" ? "health" : "";
  const id = hyperdriveId(body.id) ?? hyperdriveId(new URL(request.url).searchParams.get("id"));
  if (!action || !id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openBound(request, env, "hyperdrive", id);
  if (open instanceof Response) return open;
  const path = `/accounts/${encodeURIComponent(open.accountId)}/hyperdrive/configs/${encodeURIComponent(id)}`;
  try {
    if (action === "health") {
      const [config, metrics] = await Promise.all([
        accountJson<ConfigRow>(open.token, "GET", path, undefined, DENIED).then((row) => row ?? null),
        readMetrics(open.token, open.accountId, id),
      ]);
      return Response.json({ ...shapeConfig(config, open.resource), ...metrics } satisfies HyperdriveHealth);
    }
    if (action === "update") {
      const patch = patchBody(body.patch);
      if (!patch) return Response.json({ error: "invalid_input" }, { status: 400 });
      const result = await accountJson<ConfigRow>(open.token, "PATCH", path, patch, "hyperdrive_write_unauthorized");
      return Response.json(shapeConfig(result ?? null, open.resource));
    }
    return Response.json({ error: "invalid_input" }, { status: 400 });
  } catch (error) {
    if (error instanceof Error && (error.message === DENIED || error.message === "hyperdrive_write_unauthorized")) {
      return Response.json({ error: error.message }, { status: 403 });
    }
    return dataError(error, DENIED);
  }
}

async function readMetrics(
  token: string,
  accountId: string,
  id: string,
): Promise<Pick<HyperdriveHealth, "queries24h" | "errors24h" | "latency24h" | "pool24h">> {
  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3_600_000);
  const prior = new Date(end.getTime() - 2 * HOURS * 3_600_000);
  const variables = { account: accountId, config: id, start: start.toISOString(), end: end.toISOString(), prior: prior.toISOString() };
  const queriesQuery = `query HyperdriveQueries($account: string!, $config: string!, $start: Time!, $end: Time!, $prior: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      hourly: hyperdriveQueriesAdaptiveGroups(limit: 10000, filter: { configId: $config, datetime_geq: $start, datetime_leq: $end }) {
        count
        sum { queryLatency connectionLatency resultBytes }
        dimensions { datetimeHour cacheStatus eventStatus }
      }
      prior: hyperdriveQueriesAdaptiveGroups(limit: 100, filter: { configId: $config, datetime_geq: $prior, datetime_lt: $start }) {
        count
        dimensions { eventStatus }
      }
    } }
  }`;
  const poolQuery = `query HyperdrivePool($account: string!, $config: string!, $start: Time!, $end: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      pool: hyperdrivePoolSizesAdaptiveGroups(limit: 10000, filter: { configId: $config, datetime_geq: $start, datetime_leq: $end }) {
        max { currentPoolSize maxPoolSize waitingClients }
        avg { currentPoolSize }
        dimensions { datetimeHour coloCode }
      }
    } }
  }`;
  const [queries, pool] = await Promise.all([
    gql(token, queriesQuery, variables),
    gql(token, poolQuery, { account: accountId, config: id, start: variables.start, end: variables.end }),
  ]);
  return { ...readQueries(queries, end), pool24h: readPool(pool, end) };
}

async function gql(token: string, query: string, variables: Record<string, string>): Promise<Account | null> {
  try {
    const response = await cfStatus<GqlBody>(token, "POST", "/graphql", JSON.stringify({ query, variables }));
    const account = response.body?.data?.viewer?.accounts?.[0];
    if (response.status !== 200 || response.body?.errors?.length || !account) return null;
    return account;
  } catch {
    return null;
  }
}

export function readQueries(account: Account | null, end: Date): Pick<HyperdriveHealth, "queries24h" | "errors24h" | "latency24h"> {
  if (!account) return { queries24h: null, errors24h: null, latency24h: null };
  const rows = asRows(account.hourly);
  const zero = () => Array(HOURS).fill(0) as number[];
  const hits = zero();
  const misses = zero();
  const uncached = zero();
  const errors = zero();
  const latencySum = zero();
  const latencyCount = zero();
  let resultBytes = 0;
  let querySum = 0;
  let connSum = 0;
  let completeCount = 0;
  for (const row of rows) {
    const count = num(row.count);
    const index = hourIndex(row.dimensions?.datetimeHour ?? "", end);
    if (index < 0) continue;
    if (isError(row.dimensions?.eventStatus)) {
      errors[index] += count;
      continue;
    }
    const kind = cacheClass(row.dimensions?.cacheStatus);
    (kind === "hit" ? hits : kind === "miss" ? misses : uncached)[index] += count;
    resultBytes += num(row.sum?.resultBytes);
    querySum += num(row.sum?.queryLatency);
    connSum += num(row.sum?.connectionLatency);
    completeCount += count;
    latencySum[index] += num(row.sum?.queryLatency);
    latencyCount[index] += count;
  }
  const hitTotal = sumOf(hits);
  const missTotal = sumOf(misses);
  const errorTotal = sumOf(errors);
  const total = hitTotal + missTotal + sumOf(uncached) + errorTotal;
  const priorRows = Array.isArray(account.prior) ? asRows(account.prior) : null;
  return {
    queries24h: {
      hits,
      misses,
      uncached,
      errors,
      total,
      prior: priorRows ? priorRows.reduce((sum, row) => sum + num(row.count), 0) : null,
      resultBytes,
      hitRate: hitTotal + missTotal > 0 ? hitTotal / (hitTotal + missTotal) : null,
    },
    errors24h: {
      total: errorTotal,
      bars: errors,
      prior: priorRows ? priorRows.filter((row) => isError(row.dimensions?.eventStatus)).reduce((sum, row) => sum + num(row.count), 0) : null,
    },
    latency24h: {
      queryMs: completeCount > 0 ? querySum / completeCount : null,
      connectionMs: completeCount > 0 ? connSum / completeCount : null,
      bars: latencySum.map((value, index) => (latencyCount[index] > 0 ? value / latencyCount[index] : null)),
    },
  };
}

export function readPool(account: Account | null, end: Date): HyperdriveHealth["pool24h"] {
  if (!account) return null;
  const rows = asRows(account.pool);
  const bars = Array(HOURS).fill(0) as number[];
  const colos = new Set<string>();
  let peakOpen = 0;
  let maxPool: number | null = null;
  let peakWaiting = 0;
  let avgSum = 0;
  let avgCount = 0;
  for (const row of rows) {
    const index = hourIndex(row.dimensions?.datetimeHour ?? "", end);
    if (index < 0) continue;
    const open = num(row.max?.currentPoolSize);
    bars[index] = Math.max(bars[index], open);
    peakOpen = Math.max(peakOpen, open);
    peakWaiting = Math.max(peakWaiting, num(row.max?.waitingClients));
    const configured = finiteOrNull(row.max?.maxPoolSize);
    if (configured != null) maxPool = Math.max(maxPool ?? 0, configured);
    const avg = finiteOrNull(row.avg?.currentPoolSize);
    if (avg != null) {
      avgSum += avg;
      avgCount += 1;
    }
    if (row.dimensions?.coloCode) colos.add(row.dimensions.coloCode);
  }
  return { peakOpen, maxPool, avgOpen: avgCount ? avgSum / avgCount : null, peakWaiting, locations: colos.size, bars };
}

function intIn(value: unknown, min: number, max: number): number | null {
  const next = typeof value === "string" && value.trim() ? Number(value) : value;
  if (typeof next !== "number" || !Number.isInteger(next) || next < min || next > max) return null;
  return next;
}

function sumOf(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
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
