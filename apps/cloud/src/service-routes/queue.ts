import { cfGet, cfStatus } from "../cf.ts";
import { accountJson } from "../cf-account.ts";
import type { Env } from "../env.ts";
import { dataError, openBound } from "./helpers.ts";

const HOURS = 24;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RETENTION_MIN = 60;
const RETENTION_MAX = 14 * 86_400;
const DELAY_MAX = 86_400;

export type QueueProducer = { name: string; type: "worker" | "r2_bucket" };
export type QueueConsumerType = "worker" | "http_pull";
export type QueueConsumer = {
  name: string;
  type: QueueConsumerType;
  batchSize: number | null;
  maxRetries: number | null;
  deadLetterQueue: string | null;
};

export type QueueHealth = {
  name: string;
  id: string;
  createdAt: string | null;
  jurisdiction: string | null;
  producers: QueueProducer[];
  consumer: QueueConsumer | null;
  deliveryPaused: boolean | null;
  deliveryDelaySeconds: number | null;
  retentionSeconds: number | null;
  backlog: { messages: number | null; bytes: number | null; oldestAt: string | null } | null;
  ops24h: { writes: number[]; reads: number[]; deletes: number[]; failed: number[]; dlq: number[] } | null;
  retries24h: number | null;
  lagMs: number | null;
  billableToday: number | null;
};

type QueueRow = {
  queue_id?: string;
  queue_name?: string;
  created_on?: string;
  jurisdiction?: string | null;
  producers?: ProducerRow[];
  consumers?: ConsumerRow[];
  settings?: {
    delivery_delay?: number;
    delivery_paused?: boolean;
    message_retention_period?: number;
  };
};

type ProducerRow = { script?: string; bucket_name?: string; type?: string };
type ConsumerRow = {
  script_name?: string;
  type?: string;
  dead_letter_queue?: string;
  settings?: { batch_size?: number; max_retries?: number };
};

type GqlRow = {
  count?: number;
  sum?: { billableOperations?: number; bytes?: number };
  avg?: { messages?: number; bytes?: number; lagTime?: number; retryCount?: number };
  dimensions?: { datetimeHour?: string; actionType?: string; outcome?: string };
};

type GqlBody = {
  errors?: unknown[];
  data?: {
    viewer?: {
      accounts?: {
        hourly?: GqlRow[];
        today?: GqlRow[];
        backlog?: GqlRow[];
      }[];
    };
  };
};

export function queueBindingId(value: unknown): string | null {
  if (typeof value !== "string" || !ID.test(value) || value.includes("/") || value.includes("?")) return null;
  return value;
}

export function actionKind(value: unknown): "write" | "read" | "delete" | null {
  const next = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (next === "writemessage" || next === "write") return "write";
  if (next === "readmessage" || next === "read") return "read";
  if (next === "deletemessage" || next === "delete") return "delete";
  return null;
}

export function outcomeKind(value: unknown): "success" | "fail" | "dlq" | null {
  const next = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (next === "success" || next === "ok" || next === "acked") return "success";
  if (next === "fail" || next === "failed" || next === "failure" || next === "error") return "fail";
  if (next === "dlq" || next === "dead_letter" || next === "dead-letter") return "dlq";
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

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : request.method === "GET" ? "health" : "";
  const id = queueBindingId(body.id) ?? queueBindingId(new URL(request.url).searchParams.get("id"));
  if (!action || !id) return Response.json({ error: "invalid_input" }, { status: 400 });
  const open = await openBound(request, env, "queue", id);
  if (open instanceof Response) return open;
  try {
    if (action === "health") return Response.json(await readHealth(open.token, open.accountId, open.resource));
    const queue = await resolveQueue(open.token, open.accountId, open.resource);
    if (action === "pause") {
      if (body.paused !== true && body.paused !== false) return Response.json({ error: "invalid_input" }, { status: 400 });
      const result = await patchSettings(open.token, open.accountId, queue.id, { delivery_paused: body.paused });
      return Response.json({ paused: result.settings?.delivery_paused === true });
    }
    if (action === "retention") {
      const seconds = finiteInt(body.seconds);
      if (seconds == null || seconds < RETENTION_MIN || seconds > RETENTION_MAX) return Response.json({ error: "invalid_input" }, { status: 400 });
      const result = await patchSettings(open.token, open.accountId, queue.id, { message_retention_period: seconds });
      return Response.json({ seconds: finiteInt(result.settings?.message_retention_period) ?? seconds });
    }
    if (action === "delay") {
      const seconds = finiteInt(body.seconds);
      if (seconds == null || seconds < 0 || seconds > DELAY_MAX) return Response.json({ error: "invalid_input" }, { status: 400 });
      const result = await patchSettings(open.token, open.accountId, queue.id, { delivery_delay: seconds });
      return Response.json({ seconds: finiteInt(result.settings?.delivery_delay) ?? seconds });
    }
    if (action === "purge") {
      await accountJson(
        open.token,
        "POST",
        `/accounts/${open.accountId}/queues/${encodeURIComponent(queue.id)}/purge`,
        { delete_messages_permanently: true },
        "queue_write_unauthorized",
      );
      return Response.json({ ok: true });
    }
    return Response.json({ error: "invalid_input" }, { status: 400 });
  } catch (error) {
    return dataError(error, action === "health" ? "queue_unauthorized" : "queue_write_unauthorized");
  }
}

async function readHealth(token: string, accountId: string, resource: { id: string; name: string }): Promise<QueueHealth> {
  const queue = await resolveQueue(token, accountId, resource);
  const [backlog, metrics] = await Promise.all([readBacklog(token, accountId, queue.id), readMetrics(token, accountId, queue.id)]);
  const consumers = Array.isArray(queue.row.consumers) ? queue.row.consumers : [];
  return {
    name: queue.row.queue_name || resource.name,
    id: queue.id,
    createdAt: isoOrNull(queue.row.created_on),
    jurisdiction: jurisdictionOf(queue.row.jurisdiction),
    producers: producersOf(queue.row.producers),
    consumer: consumerOf(consumers[0]),
    deliveryPaused: typeof queue.row.settings?.delivery_paused === "boolean" ? queue.row.settings.delivery_paused : null,
    deliveryDelaySeconds: finiteInt(queue.row.settings?.delivery_delay),
    retentionSeconds: finiteInt(queue.row.settings?.message_retention_period),
    backlog,
    ops24h: metrics.ops24h,
    retries24h: metrics.retries24h,
    lagMs: metrics.lagMs,
    billableToday: metrics.billableToday,
  };
}

async function resolveQueue(token: string, accountId: string, resource: { id: string; name: string }): Promise<{ id: string; row: QueueRow }> {
  const direct = await queueGet(token, accountId, resource.id);
  if (direct?.queue_id || direct?.queue_name) {
    return { id: direct.queue_id || resource.id, row: direct };
  }
  const listed = await listQueues(token, accountId);
  const match = listed.find((row) => row.queue_id === resource.id || row.queue_name === resource.id || row.queue_name === resource.name);
  if (!match) throw new Error("not_found");
  const id = match.queue_id || resource.id;
  const full = match.queue_id ? await queueGet(token, accountId, match.queue_id) : null;
  return { id, row: full ?? match };
}

async function queueGet(token: string, accountId: string, id: string): Promise<QueueRow | null> {
  const response = await cfStatus<{ success?: boolean; result?: QueueRow }>(
    token,
    "GET",
    `/accounts/${accountId}/queues/${encodeURIComponent(id)}`,
  );
  if (response.status === 401 || response.status === 403) throw new Error("queue_unauthorized");
  if (response.status !== 200 || response.body?.success === false) return null;
  return response.body?.result ?? null;
}

async function listQueues(token: string, accountId: string): Promise<QueueRow[]> {
  const rows: QueueRow[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const body = await cfGet<{ result?: QueueRow[] }>(token, `/accounts/${accountId}/queues?per_page=100&page=${page}`);
    const batch = Array.isArray(body.result) ? body.result : [];
    rows.push(...batch);
    if (batch.length < 100) break;
  }
  return rows;
}

async function patchSettings(
  token: string,
  accountId: string,
  id: string,
  settings: { delivery_paused?: boolean; delivery_delay?: number; message_retention_period?: number },
): Promise<QueueRow> {
  const result = await accountJson<QueueRow>(
    token,
    "PATCH",
    `/accounts/${accountId}/queues/${encodeURIComponent(id)}`,
    { settings },
    "queue_write_unauthorized",
  );
  return result ?? {};
}

async function readBacklog(token: string, accountId: string, id: string): Promise<QueueHealth["backlog"]> {
  const response = await cfStatus<{
    success?: boolean;
    result?: { backlog_count?: number; backlog_bytes?: number; oldest_message_timestamp_ms?: number };
  }>(token, "GET", `/accounts/${accountId}/queues/${encodeURIComponent(id)}/metrics`);
  if (response.status === 401 || response.status === 403) throw new Error("queue_unauthorized");
  if (response.status !== 200 || response.body?.success === false) return null;
  const row = response.body?.result;
  if (!row) return null;
  const oldest = finiteInt(row.oldest_message_timestamp_ms);
  return {
    messages: finiteInt(row.backlog_count),
    bytes: finiteInt(row.backlog_bytes),
    oldestAt: oldest != null && oldest > 0 ? new Date(oldest).toISOString() : null,
  };
}

async function readMetrics(token: string, accountId: string, id: string): Promise<{
  ops24h: QueueHealth["ops24h"];
  retries24h: number | null;
  lagMs: number | null;
  billableToday: number | null;
}> {
  const empty = { ops24h: null, retries24h: null, lagMs: null, billableToday: null };
  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3_600_000);
  const today = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  const safe = id.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const variables = { account: accountId, start: start.toISOString(), end: end.toISOString(), today: today.toISOString() };
  const queryFor = (ops: string, backlog: string) => `query QueueMetrics($account: string!, $start: Time!, $end: Time!, $today: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      hourly: ${ops}(limit: 10000, filter: { datetimeHour_geq: $start, datetimeHour_leq: $end, queueId: "${safe}" }) {
        count
        sum { billableOperations }
        avg { lagTime retryCount }
        dimensions { datetimeHour actionType outcome }
      }
      today: ${ops}(limit: 10000, filter: { datetimeHour_geq: $today, datetimeHour_leq: $end, queueId: "${safe}" }) {
        sum { billableOperations }
      }
      backlog: ${backlog}(limit: 24, filter: { datetimeHour_geq: $start, datetimeHour_leq: $end, queueId: "${safe}" }) {
        avg { messages bytes }
        dimensions { datetimeHour }
      }
    } }
  }`;
  const first = await cfStatus<GqlBody>(
    token,
    "POST",
    "/graphql",
    JSON.stringify({
      query: queryFor("queueMessageOperationsAdaptiveGroups", "queueBacklogAdaptiveGroups"),
      variables,
    }),
  );
  const response =
    first.status === 200 && !first.body?.errors
      ? first
      : await cfStatus<GqlBody>(
          token,
          "POST",
          "/graphql",
          JSON.stringify({
            query: queryFor("queueMessageOperationsAdaptiveGroups", "queuesBacklogAdaptiveGroups"),
            variables,
          }),
        );
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || response.body?.errors || !account) return empty;
  const hourly = asRows(account.hourly);
  if (hourly.length === 0 && asRows(account.today).length === 0) return empty;
  const writes = hourBars(
    hourly.filter((row) => actionKind(row.dimensions?.actionType) === "write").map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.count) })),
    end,
  );
  const reads = hourBars(
    hourly.filter((row) => actionKind(row.dimensions?.actionType) === "read").map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.count) })),
    end,
  );
  const deletes = hourBars(
    hourly
      .filter((row) => actionKind(row.dimensions?.actionType) === "delete" && outcomeKind(row.dimensions?.outcome) !== "fail" && outcomeKind(row.dimensions?.outcome) !== "dlq")
      .map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.count) })),
    end,
  );
  const failed = hourBars(
    hourly
      .filter((row) => actionKind(row.dimensions?.actionType) === "delete" && outcomeKind(row.dimensions?.outcome) === "fail")
      .map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.count) })),
    end,
  );
  const dlq = hourBars(
    hourly
      .filter((row) => actionKind(row.dimensions?.actionType) === "delete" && outcomeKind(row.dimensions?.outcome) === "dlq")
      .map((row) => ({ hour: row.dimensions?.datetimeHour ?? "", value: num(row.count) })),
    end,
  );
  const retryFromAvg = Math.round(
    hourly.filter((row) => actionKind(row.dimensions?.actionType) === "read").reduce((total, row) => total + num(row.avg?.retryCount) * Math.max(1, num(row.count)), 0),
  );
  const retries24h = retryFromAvg > 0 ? retryFromAvg : null;
  const lagRows = hourly.filter((row) => actionKind(row.dimensions?.actionType) === "read" || actionKind(row.dimensions?.actionType) === "delete");
  const lagWeight = lagRows.reduce((total, row) => total + Math.max(1, num(row.count)), 0);
  const lagSum = lagRows.reduce((total, row) => total + num(row.avg?.lagTime) * Math.max(1, num(row.count)), 0);
  const billableToday = sumField(asRows(account.today), (row) => row.sum?.billableOperations);
  return {
    ops24h: { writes, reads, deletes, failed, dlq },
    retries24h,
    lagMs: lagWeight > 0 && lagSum > 0 ? lagSum / lagWeight : null,
    billableToday: asRows(account.today).length === 0 ? null : billableToday,
  };
}

function producersOf(rows: ProducerRow[] | undefined): QueueProducer[] {
  if (!Array.isArray(rows)) return [];
  const out: QueueProducer[] = [];
  for (const row of rows) {
    if (row.type === "r2_bucket" || row.bucket_name) {
      const name = typeof row.bucket_name === "string" && row.bucket_name ? row.bucket_name : "";
      if (name) out.push({ name, type: "r2_bucket" });
      continue;
    }
    const name = typeof row.script === "string" && row.script ? row.script : "";
    if (name) out.push({ name, type: "worker" });
  }
  return out;
}

function consumerOf(row: ConsumerRow | undefined): QueueConsumer | null {
  if (!row) return null;
  const http = row.type === "http_pull" || row.type === "http";
  const name = typeof row.script_name === "string" && row.script_name ? row.script_name : http ? "HTTP pull" : "";
  if (!name && !http) return null;
  const dlq = typeof row.dead_letter_queue === "string" ? row.dead_letter_queue.trim() : "";
  return {
    name: name || "HTTP pull",
    type: http ? "http_pull" : "worker",
    batchSize: finiteInt(row.settings?.batch_size),
    maxRetries: finiteInt(row.settings?.max_retries),
    deadLetterQueue: dlq || null,
  };
}

function jurisdictionOf(value: string | null | undefined): string | null {
  const next = typeof value === "string" ? value.trim().toLowerCase() : "";
  return next === "eu" || next === "us" || next === "fedramp" ? next : null;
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

function finiteInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function sumField(rows: GqlRow[], read: (row: GqlRow) => number | undefined): number {
  return rows.reduce((total, row) => total + num(read(row)), 0);
}
