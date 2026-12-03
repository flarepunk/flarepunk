import { cfStatus } from "../cf.ts";
import { accountBody } from "../cf-account.ts";
import type { Env } from "../env.ts";
import { dataError, openBound } from "./helpers.ts";

// Durable Objects are compute, not a data plane: the public API exposes exactly two reads
// (list namespaces, list objects with id + hasStoredData). Everything else here comes from
// the GraphQL analytics datasets, keyed by namespace id.
const HOURS = 24;
const ID = /^[A-Za-z0-9_$][A-Za-z0-9_$.-]{0,127}$/;
const OBJECT_LIMIT_MIN = 10;
const OBJECT_LIMIT_MAX = 1_000;
const DEFAULT_MEMORY_MB = 128;

export type ObjectNamespaceRef = { id: string; class: string; script: string };

export type ObjectHealth = {
  name: string;
  id: string;
  class: string;
  script: string;
  useSqlite: boolean | null;
  candidates: ObjectNamespaceRef[];
  storage: { bytes: number | null } | null;
  ops24h: { requests: number[]; errors: number[]; wsIn: number[]; wsOut: number[] } | null;
  cpu24h: { totalMs: number | null; avgMs: number | null } | null;
  duration24h: { gbSeconds: number | null; bars: number[] } | null;
  memory24h: { p50: number | null; p90: number | null; p99: number | null; limitMb: number | null; bars: number[] } | null;
  ws24h: { inbound: number | null; outbound: number | null; peakConnections: number | null } | null;
  failures24h: { total: number; fatal: number; exceededCpu: number; exceededMemory: number; bars: number[] } | null;
  today: { requests: number | null; durationGbSeconds: number | null } | null;
};

export type ObjectRow = {
  id: string;
  hasStoredData: boolean;
  requests: number | null;
  errors: number | null;
  memoryP99: number | null;
  peakConnections: number | null;
};

export type ObjectPage = {
  namespace: ObjectNamespaceRef & { name: string; useSqlite: boolean | null };
  objects: ObjectRow[];
  cursor: string | null;
  metrics: "ok" | "unavailable";
};

type NamespaceRow = {
  id?: string;
  class?: string;
  name?: string;
  script?: string;
  use_sqlite?: boolean;
};

type DurableObjectRow = { id?: string; hasStoredData?: boolean };

type GqlInvocationRow = {
  sum?: { requests?: number; errors?: number };
  dimensions?: { datetimeHour?: string; objectId?: string };
};

type GqlPeriodicRow = {
  sum?: {
    cpuTime?: number;
    duration?: number;
    inboundWebsocketMsgCount?: number;
    outboundWebsocketMsgCount?: number;
    exceededCpuErrors?: number;
    exceededMemoryErrors?: number;
    fatalInternalErrors?: number;
  };
  quantiles?: { memoryUsageBytesP50?: number; memoryUsageBytesP90?: number; memoryUsageBytesP99?: number };
  max?: { memoryUsageBytes?: number; activeWebsocketConnections?: number };
  dimensions?: { datetimeHour?: string; actorMemoryMb?: number; objectId?: string };
};

type GqlStorageRow = {
  max?: { storedBytes?: number };
  dimensions?: { datetimeHour?: string };
};

type GqlBody = {
  errors?: unknown[];
  data?: {
    viewer?: {
      accounts?: {
        hourly?: GqlInvocationRow[];
        periodic?: GqlPeriodicRow[];
        storage?: GqlStorageRow[];
        todayRequests?: GqlInvocationRow[];
        todayDuration?: GqlPeriodicRow[];
        objectRequests?: GqlInvocationRow[];
        objectPeriodic?: GqlPeriodicRow[];
      }[];
    };
  };
};

export function objectBindingId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const next = value.trim();
  if (!ID.test(next)) return null;
  return next;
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

// A namespace is per class, but a class name is only unique inside one script, so two Workers
// can own the same class name. Prefer the caller's script hint, then an exact name match, then
// the first namespace, and always hand back the candidates so the pane can offer a picker.
export function pickNamespace(rows: NamespaceRow[], id: string, hint: string | null): {
  id: string;
  class: string;
  name: string;
  script: string;
  useSqlite: boolean | null;
  candidates: ObjectNamespaceRef[];
} {
  const matches = rows.filter((row) => row.class === id || row.name === id);
  if (matches.length === 0) throw new Error("not_found");
  const hinted = hint ? matches.filter((row) => row.script === hint) : [];
  const chosen = hinted[0] ?? matches.find((row) => row.name === id) ?? matches[0];
  if (!chosen) throw new Error("not_found");
  return {
    id: chosen.id || id,
    class: chosen.class || id,
    name: chosen.name || id,
    script: chosen.script || "",
    useSqlite: typeof chosen.use_sqlite === "boolean" ? chosen.use_sqlite : null,
    candidates: matches
      .map((row) => ({ id: row.id || "", class: row.class || id, script: row.script || "" }))
      .filter((row) => row.id !== ""),
  };
}

export function memoryLimitMb(rows: GqlPeriodicRow[]): number | null {
  let limit = 0;
  for (const row of rows) {
    const value = row.dimensions?.actorMemoryMb;
    if (typeof value === "number" && Number.isFinite(value) && value > limit) limit = value;
  }
  return limit > 0 ? limit : DEFAULT_MEMORY_MB;
}

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : request.method === "GET" ? "health" : "";
  const id = objectBindingId(body.id) ?? objectBindingId(new URL(request.url).searchParams.get("id"));
  if (!action || !id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openBound(request, env, "durable_object_namespace", id);
  if (open instanceof Response) return open;
  const hint = typeof body.script === "string" && body.script ? body.script : null;
  try {
    const namespace = pickNamespace(await listNamespaces(open.token, open.accountId), id, hint);
    if (action === "health") return Response.json(await readHealth(open.token, open.accountId, namespace));
    if (action === "objects") return Response.json(await readObjects(open.token, open.accountId, namespace, body));
    return Response.json({ error: "invalid_input" }, { status: 400 });
  } catch (error) {
    return dataError(error, "object_unauthorized");
  }
}

async function listNamespaces(token: string, accountId: string): Promise<NamespaceRow[]> {
  const rows: NamespaceRow[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const body = await accountBody<{ result?: NamespaceRow[] }>(
      token,
      "GET",
      `/accounts/${accountId}/workers/durable_objects/namespaces?per_page=100&page=${page}`,
      undefined,
      "object_unauthorized",
    );
    const batch = Array.isArray(body.result) ? body.result : [];
    rows.push(...batch);
    if (batch.length < 100) break;
  }
  return rows;
}

async function readHealth(
  token: string,
  accountId: string,
  namespace: ReturnType<typeof pickNamespace>,
): Promise<ObjectHealth> {
  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3_600_000);
  const today = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  const rows = await readMetrics(token, accountId, namespace.id, start, end, today);
  const base = {
    name: namespace.name,
    id: namespace.id,
    class: namespace.class,
    script: namespace.script,
    useSqlite: namespace.useSqlite,
    candidates: namespace.candidates,
  };
  if (!rows) {
    return {
      ...base,
      storage: null,
      ops24h: null,
      cpu24h: null,
      duration24h: null,
      memory24h: null,
      ws24h: null,
      failures24h: null,
      today: null,
    };
  }
  return { ...base, ...rows };
}

async function readMetrics(
  token: string,
  accountId: string,
  namespaceId: string,
  start: Date,
  end: Date,
  today: Date,
): Promise<Omit<ObjectHealth, "name" | "id" | "class" | "script" | "useSqlite" | "candidates"> | null> {
  const safe = namespaceId.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const filter = `datetimeHour_geq: $start, datetimeHour_leq: $end, namespaceId: "${safe}"`;
  const todayFilter = `datetimeHour_geq: $today, datetimeHour_leq: $end, namespaceId: "${safe}"`;
  const query = `query ObjectMetrics($account: string!, $start: Time!, $end: Time!, $today: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      hourly: durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: { ${filter} }) {
        sum { requests errors }
        dimensions { datetimeHour }
      }
      periodic: durableObjectsPeriodicGroups(limit: 10000, filter: { ${filter} }) {
        sum { cpuTime duration inboundWebsocketMsgCount outboundWebsocketMsgCount exceededCpuErrors exceededMemoryErrors fatalInternalErrors }
        quantiles { memoryUsageBytesP50 memoryUsageBytesP90 memoryUsageBytesP99 }
        max { memoryUsageBytes activeWebsocketConnections }
        dimensions { datetimeHour actorMemoryMb }
      }
      storage: durableObjectsStorageGroups(limit: 10000, filter: { datetimeHour_geq: $start, datetimeHour_leq: $end, namespaceIds_has: "${safe}" }) {
        max { storedBytes }
        dimensions { datetimeHour }
      }
      todayRequests: durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: { ${todayFilter} }) {
        sum { requests }
      }
      todayDuration: durableObjectsPeriodicGroups(limit: 10000, filter: { ${todayFilter} }) {
        sum { duration }
      }
    } }
  }`;
  const response = await cfStatus<GqlBody>(
    token,
    "POST",
    "/graphql",
    JSON.stringify({ query, variables: { account: accountId, start: start.toISOString(), end: end.toISOString(), today: today.toISOString() } }),
  );
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || response.body?.errors || !account) return null;
  const hourly = asRows(account.hourly);
  const periodic = asRows(account.periodic);
  const storage = asRows(account.storage);
  if (hourly.length === 0 && periodic.length === 0 && storage.length === 0) return null;

  const pick = (read: (row: GqlInvocationRow) => number | undefined) =>
    hourBars(hourly.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(read(row)) })), end);
  const requests = pick((row) => row.sum?.requests);
  const errors = pick((row) => row.sum?.errors);
  const wsIn = hourBars(
    periodic.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.sum?.inboundWebsocketMsgCount) })),
    end,
  );
  const wsOut = hourBars(
    periodic.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.sum?.outboundWebsocketMsgCount) })),
    end,
  );
  const duration = hourBars(
    periodic.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.sum?.duration) })),
    end,
  );
  const memoryBars = hourBars(
    periodic.map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.quantiles?.memoryUsageBytesP99) })),
    end,
  );
  const failureBars = hourBars(
    periodic.map((row) => ({
      hour: row.dimensions?.datetimeHour ?? "",
      value: num(row.sum?.fatalInternalErrors) + num(row.sum?.exceededCpuErrors) + num(row.sum?.exceededMemoryErrors),
    })),
    end,
  );
  const cpuUs = sumField(periodic, (row) => row.sum?.cpuTime);
  const requestTotal = sum(requests);
  const fatal = sumField(periodic, (row) => row.sum?.fatalInternalErrors);
  const exceededCpu = sumField(periodic, (row) => row.sum?.exceededCpuErrors);
  const exceededMemory = sumField(periodic, (row) => row.sum?.exceededMemoryErrors);
  const stored = Math.max(0, ...storage.map((row) => num(row.max?.storedBytes)));
  return {
    storage: { bytes: stored > 0 ? stored : null },
    ops24h: { requests, errors, wsIn, wsOut },
    cpu24h: {
      totalMs: cpuUs > 0 ? cpuUs / 1000 : null,
      avgMs: cpuUs > 0 && requestTotal > 0 ? cpuUs / 1000 / requestTotal : null,
    },
    duration24h: { gbSeconds: sum(duration), bars: duration },
    memory24h: {
      p50: Math.max(0, ...periodic.map((row) => num(row.quantiles?.memoryUsageBytesP50))) || null,
      p90: Math.max(0, ...periodic.map((row) => num(row.quantiles?.memoryUsageBytesP90))) || null,
      p99: Math.max(0, ...periodic.map((row) => num(row.quantiles?.memoryUsageBytesP99))) || null,
      limitMb: memoryLimitMb(periodic),
      bars: memoryBars,
    },
    ws24h: {
      inbound: sumField(periodic, (row) => row.sum?.inboundWebsocketMsgCount),
      outbound: sumField(periodic, (row) => row.sum?.outboundWebsocketMsgCount),
      peakConnections: Math.max(0, ...periodic.map((row) => num(row.max?.activeWebsocketConnections))) || null,
    },
    failures24h: { total: fatal + exceededCpu + exceededMemory, fatal, exceededCpu, exceededMemory, bars: failureBars },
    today: {
      requests: sumField(asRows(account.todayRequests), (row) => row.sum?.requests),
      durationGbSeconds: sumField(asRows(account.todayDuration), (row) => row.sum?.duration),
    },
  };
}

async function readObjects(
  token: string,
  accountId: string,
  namespace: ReturnType<typeof pickNamespace>,
  body: Record<string, unknown>,
): Promise<ObjectPage> {
  const limit = clamp(finiteInt(body.limit) ?? 100, OBJECT_LIMIT_MIN, OBJECT_LIMIT_MAX);
  const cursor = typeof body.cursor === "string" && body.cursor ? body.cursor : null;
  const query = `?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
  const page = await accountBody<{ result?: DurableObjectRow[]; result_info?: { cursor?: string } }>(
    token,
    "GET",
    `/accounts/${accountId}/workers/durable_objects/namespaces/${encodeURIComponent(namespace.id)}/objects${query}`,
    undefined,
    "object_unauthorized",
    true,
  );
  const rows = Array.isArray(page.result) ? page.result : [];
  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3_600_000);
  const metrics = rows.length > 0 ? await readObjectMetrics(token, accountId, namespace.id, start, end) : null;
  return {
    namespace: { id: namespace.id, class: namespace.class, script: namespace.script, name: namespace.name, useSqlite: namespace.useSqlite },
    objects: rows.map((row) => {
      const id = typeof row.id === "string" ? row.id : "";
      const found = metrics?.get(id) ?? null;
      return {
        id,
        hasStoredData: row.hasStoredData === true,
        requests: found?.requests ?? null,
        errors: found?.errors ?? null,
        memoryP99: found?.memoryP99 ?? null,
        peakConnections: found?.peakConnections ?? null,
      };
    }),
    cursor: typeof page.result_info?.cursor === "string" && page.result_info.cursor ? page.result_info.cursor : null,
    metrics: metrics ? "ok" : "unavailable",
  };
}

async function readObjectMetrics(
  token: string,
  accountId: string,
  namespaceId: string,
  start: Date,
  end: Date,
): Promise<Map<string, { requests: number; errors: number; memoryP99: number | null; peakConnections: number | null }> | null> {
  const safe = namespaceId.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const filter = `datetimeHour_geq: $start, datetimeHour_leq: $end, namespaceId: "${safe}"`;
  const query = `query ObjectRows($account: string!, $start: Time!, $end: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      objectRequests: durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: { ${filter} }) {
        sum { requests errors }
        dimensions { objectId }
      }
      objectPeriodic: durableObjectsPeriodicGroups(limit: 10000, filter: { ${filter} }) {
        quantiles { memoryUsageBytesP99 }
        max { activeWebsocketConnections }
        dimensions { objectId }
      }
    } }
  }`;
  const response = await cfStatus<GqlBody>(
    token,
    "POST",
    "/graphql",
    JSON.stringify({ query, variables: { account: accountId, start: start.toISOString(), end: end.toISOString() } }),
  );
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || response.body?.errors || !account) return null;
  const out = new Map<string, { requests: number; errors: number; memoryP99: number | null; peakConnections: number | null }>();
  for (const row of asRows(account.objectRequests)) {
    const id = row.dimensions?.objectId;
    if (!id) continue;
    const current = out.get(id) ?? { requests: 0, errors: 0, memoryP99: null, peakConnections: null };
    current.requests += num(row.sum?.requests);
    current.errors += num(row.sum?.errors);
    out.set(id, current);
  }
  for (const row of asRows(account.objectPeriodic)) {
    const id = row.dimensions?.objectId;
    if (!id) continue;
    const current = out.get(id) ?? { requests: 0, errors: 0, memoryP99: null, peakConnections: null };
    const memory = num(row.quantiles?.memoryUsageBytesP99);
    const peak = num(row.max?.activeWebsocketConnections);
    if (memory > (current.memoryP99 ?? 0)) current.memoryP99 = memory;
    if (peak > (current.peakConnections ?? 0)) current.peakConnections = peak;
    out.set(id, current);
  }
  return out;
}

function asRows<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

function num(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function finiteInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function sumField<T>(rows: T[], read: (row: T) => number | undefined): number {
  return rows.reduce((total, row) => total + num(read(row)), 0);
}
