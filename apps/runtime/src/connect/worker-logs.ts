import { accountCall, accountJson } from "./cf-account.ts";

export type WorkerLogFact = { label: string; value: string };

export type WorkerLogEvent = {
  id: string;
  timestamp: number;
  level: string;
  message: string;
  outcome: string | null;
  method: string | null;
  path: string | null;
  status: number | null;
  cpuMs: number | null;
  eventType: string | null;
  invocation: boolean;
  facts: WorkerLogFact[];
  detail: string | null;
};

export type WorkerLogsPage = {
  status: "ok" | "reconnect" | "unavailable";
  events: WorkerLogEvent[];
  nextOffset: string | null;
  from: number;
  to: number;
};

export type LogFilter = { q: string; errors: boolean };

type ObservabilityFilter =
  | { id: string; key: string; operation: string; type: string; value?: string }
  | { kind: "group"; filterCombination: "or"; filters: ObservabilityFilter[] };

const SCRIPT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const LIMIT = 50;
const HOUR_MS = 60 * 60 * 1000;
const IDLE_MS = 45_000;
const HARD_MS = 15 * 60 * 1000;
const HEARTBEAT_MS = 20_000;
const MESSAGE_MAX = 500;

export function isScriptName(value: string): boolean {
  return SCRIPT.test(value);
}

export function parseLogFilter(params: URLSearchParams): LogFilter {
  return {
    q: (params.get("q") ?? "").trim().slice(0, 200),
    errors: params.get("errors") === "1" || params.get("errors") === "true",
  };
}

export function buildObservabilityFilters(scriptName: string, filter: LogFilter): ObservabilityFilter[] {
  const filters: ObservabilityFilter[] = [{ id: "1", key: "$metadata.service", operation: "eq", type: "string", value: scriptName }];
  if (filter.q) filters.push({ id: "2", key: "$metadata.message", operation: "includes", type: "string", value: filter.q });
  if (filter.errors) {
    filters.push({
      kind: "group",
      filterCombination: "or",
      filters: [
        { id: "e1", key: "$metadata.level", operation: "eq", type: "string", value: "error" },
        { id: "e2", key: "$workers.outcome", operation: "neq", type: "string", value: "ok" },
      ],
    });
  }
  return filters;
}

export function mapLogEvent(raw: unknown): WorkerLogEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const meta = obj(row.$metadata) ?? row;
  const workers = obj(row.$workers) ?? {};
  const event = obj(workers.event) ?? {};
  const request = obj(event.request) ?? obj(workers.eventRequest) ?? {};
  const response = obj(event.response) ?? {};
  const id = str(meta.id) || str(row.id);
  if (!id) return null;
  const url = str(request.url) || str(request.path) || str(meta.url);
  const eventType = normalizeType(str(workers.eventType) || str(meta.origin));
  const metaLevel = str(meta.level);
  const method = str(request.method) || null;
  const message =
    str(meta.message) ||
    str(meta.error) ||
    joinMethodUrl(method ?? "", url) ||
    str(meta.trigger) ||
    str(workers.outcome) ||
    eventType ||
    "log";
  const invocation = isInvocation(str(meta.type), workers, { eventType, method, message });
  const level = metaLevel || (str(workers.outcome) && str(workers.outcome) !== "ok" ? "error" : "info");
  return assembleLogEvent({
    id,
    timestamp: timestampOf(
      row.timestamp,
      meta.timestamp,
      meta.ts,
      meta.startTime,
      workers.eventTimestamp,
      event.scheduledTime,
      event.scheduledTimeMs,
      meta.time,
    ),
    level,
    message,
    outcome: str(workers.outcome) || null,
    method,
    path: pathOf(url),
    status: num(response.status) ?? num(meta.statusCode),
    cpuMs: num(workers.cpuTimeMs) ?? num(workers.cpuTime),
    eventType,
    invocation,
    cron: str(event.cron) || cronFromMessage(str(meta.message) || str(meta.trigger)),
    queue: str(event.queueName) || str(event.queue),
    batchSize: num(event.batchSize),
    mailFrom: str(event.mailFrom),
    mailTo: str(event.rcptTo),
    rpc: str(event.rpcMethod) || str(event.methodName),
    ws: str(event.type) || websocketType(event),
    alarm: timestampOf(event.scheduledTimeMs, event.scheduledTime),
    source: row.source,
  });
}

export function mapTailInvocation(raw: unknown): WorkerLogEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (!("outcome" in row) && !("eventTimestamp" in row) && !("logs" in row)) return null;
  const event = obj(row.event) ?? {};
  const request = obj(event.request) ?? {};
  const url = str(request.url);
  const method = str(request.method);
  const logs = Array.isArray(row.logs) ? row.logs : [];
  const exceptions = Array.isArray(row.exceptions) ? row.exceptions : [];
  const logText = logs
    .map((item) => {
      const entry = obj(item);
      if (!entry) return "";
      const message = entry.message;
      if (Array.isArray(message)) return message.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ");
      return str(message);
    })
    .filter(Boolean)
    .join(" · ");
  const outcome = str(row.outcome);
  const failed = Boolean(exceptions.length) || (outcome !== "" && outcome !== "ok");
  const timestamp = num(row.eventTimestamp) ?? 0;
  const id = `${timestamp}:${method}:${url}`.slice(0, 180) || String(timestamp);
  const eventType = tailEventType(event, method);
  return assembleLogEvent({
    id,
    timestamp,
    level: failed ? "error" : "info",
    message: logText || joinMethodUrl(method, url) || outcome || "invocation",
    outcome: outcome || null,
    method: method || null,
    path: pathOf(url),
    status: num(obj(event.response)?.status),
    cpuMs: num(row.cpuTime) ?? num(row.cpuTimeMs),
    eventType,
    invocation: true,
    cron: str(event.cron),
    queue: str(event.queue),
    batchSize: num(event.batchSize),
    mailFrom: str(event.mailFrom),
    mailTo: str(event.rcptTo),
    rpc: str(event.rpcMethod),
    ws: websocketType(event),
    alarm: str(event.cron) ? 0 : timestampOf(event.scheduledTime),
    source: null,
  });
}

export async function readWorkerLogs(
  token: string,
  accountId: string,
  scriptName: string,
  filter: LogFilter,
  options: { from?: number; to?: number; offset?: string },
): Promise<WorkerLogsPage> {
  const to = options.to && options.to > 0 ? options.to : Date.now();
  const from = options.from && options.from > 0 && options.from < to ? options.from : to - HOUR_MS;
  const empty = (status: WorkerLogsPage["status"]): WorkerLogsPage => ({ status, events: [], nextOffset: null, from, to });
  if (!SCRIPT.test(scriptName)) return empty("unavailable");
  const body = {
    queryId: "flarepunk-worker-logs",
    dry: true,
    view: "events",
    limit: LIMIT,
    timeframe: { from, to },
    ...(options.offset ? { offset: options.offset } : {}),
    parameters: {
      datasets: ["cloudflare-workers"],
      filterCombination: "and",
      filters: buildObservabilityFilters(scriptName, filter),
    },
  };
  const response = await accountCall(token, "POST", `/accounts/${accountId}/workers/observability/telemetry/query`, JSON.stringify(body), "application/json");
  if (response.status === 401 || response.status === 403) return empty("reconnect");
  const parsed = (await response.json().catch(() => null)) as { success?: boolean; result?: { events?: { events?: unknown[] } | unknown[] } } | null;
  if (!response.ok || parsed?.success === false || !parsed) return empty("unavailable");
  const bucket = parsed.result?.events;
  const rawEvents = Array.isArray(bucket) ? bucket : bucket && typeof bucket === "object" ? bucket.events : [];
  const events = (Array.isArray(rawEvents) ? rawEvents : []).map(mapLogEvent).filter((row): row is WorkerLogEvent => Boolean(row)).slice(0, LIMIT);
  const last = events[events.length - 1];
  return {
    status: "ok",
    events,
    nextOffset: events.length === LIMIT && last ? last.id : null,
    from,
    to,
  };
}

export async function proxyWorkerLogsLive(input: {
  token: string;
  accountId: string;
  scriptName: string;
  filter: LogFilter;
}): Promise<Response> {
  if (!SCRIPT.test(input.scriptName)) return Response.json({ error: "invalid_input" }, { status: 400 });
  const prepared = await prepareUpstream(input);
  if ("error" in prepared) {
    return Response.json({ error: prepared.error }, { status: prepared.error === "reconnect" ? 403 : 502 });
  }
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  attachProxy(server, prepared, input);
  return new Response(null, { status: 101, webSocket: client });
}

type Upstream = {
  socket: WebSocket;
  kind: "observability" | "classic";
  tailId?: string;
};

async function prepareUpstream(input: {
  token: string;
  accountId: string;
  scriptName: string;
  filter: LogFilter;
}): Promise<Upstream | { error: "reconnect" | "unavailable" }> {
  try {
    const result = await accountJson<{ wsUrl?: string }>(
      input.token,
      "POST",
      `/accounts/${input.accountId}/workers/observability/telemetry/live-tail`,
      { filterCombination: "and", filters: buildObservabilityFilters(input.scriptName, input.filter) },
      "reconnect",
    );
    if (result?.wsUrl) {
      const socket = await openUpstream(result.wsUrl);
      if (socket) return { socket, kind: "observability" };
    }
  } catch (error) {
    if (error instanceof Error && error.message === "reconnect") {
      // Fall through to classic tail; Editor can start wrangler-style tails.
    } else {
      // Observability query/live-tail can 403 on read-only grants. Try classic next.
    }
  }
  try {
    const result = await accountJson<{ id?: string; url?: string }>(
      input.token,
      "POST",
      `/accounts/${input.accountId}/workers/scripts/${encodeURIComponent(input.scriptName)}/tails`,
      {},
      "reconnect",
    );
    if (!result?.url) return { error: "unavailable" };
    const socket = await openUpstream(result.url, "trace-v1");
    if (!socket) return { error: "unavailable" };
    return { socket, kind: "classic", tailId: result.id };
  } catch (error) {
    if (error instanceof Error && error.message === "reconnect") return { error: "reconnect" };
    return { error: "unavailable" };
  }
}

async function openUpstream(url: string, protocol?: string): Promise<WebSocket | null> {
  const href = url.replace(/^ws:/i, "http:").replace(/^wss:/i, "https:");
  const headers = new Headers({ Upgrade: "websocket" });
  if (protocol) headers.set("Sec-WebSocket-Protocol", protocol);
  const response = await fetch(href, { headers });
  const socket = response.webSocket;
  if (!socket) return null;
  socket.accept();
  return socket;
}

function attachProxy(client: WebSocket, upstream: Upstream, input: { token: string; accountId: string; scriptName: string }): void {
  let lastClient = Date.now();
  const started = Date.now();
  const heartbeat = upstream.kind === "observability" ? setInterval(() => void pingHeartbeat(input), HEARTBEAT_MS) : undefined;
  const watchdog = setInterval(() => {
    if (Date.now() - lastClient > IDLE_MS || Date.now() - started > HARD_MS) closeBoth("idle");
  }, 5_000);

  function closeBoth(_reason: string) {
    clearInterval(watchdog);
    if (heartbeat) clearInterval(heartbeat);
    try {
      client.close();
    } catch {
      // already closed
    }
    try {
      upstream.socket.close();
    } catch {
      // already closed
    }
    if (upstream.kind === "classic" && upstream.tailId) {
      void accountCall(
        input.token,
        "DELETE",
        `/accounts/${input.accountId}/workers/scripts/${encodeURIComponent(input.scriptName)}/tails/${encodeURIComponent(upstream.tailId)}`,
      ).catch(() => {});
    }
  }

  client.addEventListener("message", () => {
    lastClient = Date.now();
  });
  client.addEventListener("close", () => closeBoth("client"));
  client.addEventListener("error", () => closeBoth("client_error"));
  upstream.socket.addEventListener("close", () => closeBoth("upstream"));
  upstream.socket.addEventListener("error", () => closeBoth("upstream_error"));
  upstream.socket.addEventListener("message", (event) => {
    const events = eventsFromUpstream(event.data, upstream.kind);
    for (const row of events) {
      try {
        client.send(JSON.stringify({ type: "event", event: row }));
      } catch {
        closeBoth("send");
        return;
      }
    }
  });
  try {
    client.send(JSON.stringify({ type: "status", status: "live", source: upstream.kind }));
  } catch {
    closeBoth("send");
  }
}

async function pingHeartbeat(input: { token: string; accountId: string; scriptName: string }): Promise<void> {
  try {
    await accountCall(
      input.token,
      "POST",
      `/accounts/${input.accountId}/workers/observability/telemetry/live-tail/heartbeat`,
      JSON.stringify({ scriptId: input.scriptName }),
      "application/json",
    );
  } catch {
    // Dropping a heartbeat ends eligibility; the watchdog closes the sockets.
  }
}

function eventsFromUpstream(data: unknown, kind: Upstream["kind"]): WorkerLogEvent[] {
  const text = typeof data === "string" ? data : data instanceof ArrayBuffer ? new TextDecoder().decode(data) : "";
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const mapped: WorkerLogEvent[] = [];
  for (const row of rows) {
    const event = kind === "classic" ? mapTailInvocation(row) ?? mapLogEvent(row) : mapLogEvent(row) ?? mapTailInvocation(row);
    if (event) mapped.push(event);
  }
  return mapped;
}

function obj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function timestampOf(...values: unknown[]): number {
  for (const value of values) {
    const n = num(value);
    if (n && n > 0) return n;
    if (typeof value === "string" && value.trim()) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}

const CRON = /^(\S+\s+){4}\S+$/;

function cronFromMessage(message: string): string | null {
  const trimmed = message.trim();
  return CRON.test(trimmed) ? trimmed : null;
}

type LogParts = {
  id: string;
  timestamp: number;
  level: string;
  message: string;
  outcome: string | null;
  method: string | null;
  path: string | null;
  status: number | null;
  cpuMs: number | null;
  eventType: string | null;
  invocation: boolean;
  cron: string | null;
  queue: string | null;
  batchSize: number | null;
  mailFrom: string | null;
  mailTo: string | null;
  rpc: string | null;
  ws: string | null;
  alarm: number;
  source: unknown;
};

function assembleLogEvent(parts: LogParts): WorkerLogEvent {
  const message = parts.message.slice(0, MESSAGE_MAX);
  return {
    id: parts.id,
    timestamp: Number.isFinite(parts.timestamp) ? parts.timestamp : 0,
    level: parts.level,
    message,
    outcome: parts.outcome,
    method: parts.method,
    path: parts.path,
    status: parts.status,
    cpuMs: parts.cpuMs,
    eventType: parts.eventType,
    invocation: parts.invocation,
    facts: buildFacts(parts),
    detail: buildDetail(parts.source, parts.message),
  };
}

function isInvocation(
  metaType: string,
  workers: Record<string, unknown>,
  hint: { eventType: string | null; method: string | null; message: string },
): boolean {
  if (metaType === "cf-worker-event") return true;
  if (metaType === "cf-worker" || metaType === "cf-worker-log") return false;
  if (hint.method || str(workers.outcome)) return true;
  if (hint.eventType === "cron" && cronFromMessage(hint.message)) return true;
  return false;
}

function normalizeType(value: string): string | null {
  if (!value) return null;
  if (value === "scheduled") return "cron";
  if (value === "worker_rpc") return "rpc";
  if (value === "hibernatable_web_socket") return "websocket";
  return value;
}

function tailEventType(event: Record<string, unknown>, method: string): string | null {
  if (method || "request" in event) return "fetch";
  if ("cron" in event) return "cron";
  if ("queue" in event) return "queue";
  if ("mailFrom" in event || "rcptTo" in event) return "email";
  if ("rpcMethod" in event) return "rpc";
  if ("scheduledTime" in event) return "alarm";
  if ("consumedEvents" in event) return "tail";
  return websocketType(event) ? "websocket" : null;
}

function websocketType(event: Record<string, unknown>): string | null {
  const close = obj(event.close);
  if (close) return num(close.code) != null ? `close ${close.code}` : "close";
  if ("message" in event && !("cron" in event) && !("queue" in event)) return "message";
  if (event.error === true || str(event.type) === "error") return "error";
  const type = str(event.type);
  return type === "message" || type === "close" || type === "error" ? type : null;
}

function buildFacts(parts: LogParts): WorkerLogFact[] {
  if (!parts.invocation) return [];
  const facts: WorkerLogFact[] = [];
  const add = (label: string, value: string | number | null | undefined) => {
    if (value == null || value === "") return;
    facts.push({ label, value: String(value) });
  };
  const cpu = parts.cpuMs != null ? `${parts.cpuMs} ms` : null;
  const type = parts.eventType;
  if (type === "fetch" || parts.method || parts.status != null) {
    add("req", joinMethodUrl(parts.method ?? "", parts.path ?? ""));
    add("status", parts.status);
    add("outcome", parts.outcome);
    add("cpu", cpu);
    return facts;
  }
  if (type === "cron") {
    add("cron", parts.cron && parts.cron !== parts.message.trim() ? parts.cron : null);
    add("outcome", parts.outcome);
    add("cpu", cpu);
    return facts;
  }
  if (type === "queue") {
    add("queue", parts.queue);
    add("batch", parts.batchSize);
    add("outcome", parts.outcome);
    add("cpu", cpu);
    return facts;
  }
  if (type === "email") {
    add("to", parts.mailTo);
    add("from", parts.mailFrom);
    add("outcome", parts.outcome);
    return facts;
  }
  if (type === "alarm") {
    add("alarm", parts.alarm ? formatFactTime(parts.alarm) : null);
    add("outcome", parts.outcome);
    add("cpu", cpu);
    return facts;
  }
  if (type === "rpc" || type === "jsrpc") {
    add("rpc", parts.rpc);
    add("outcome", parts.outcome);
    add("cpu", cpu);
    return facts;
  }
  if (type === "websocket") {
    add("ws", parts.ws);
    add("outcome", parts.outcome);
    return facts;
  }
  if (type === "tail") {
    add("outcome", parts.outcome);
    return facts;
  }
  add("outcome", parts.outcome);
  add("cpu", cpu);
  return facts;
}

function buildDetail(source: unknown, message: string): string | null {
  const fromSource = obj(source) && looksLikePayload(source) ? prettyJson(source) : null;
  return fromSource || jsonFromMessage(message);
}

function looksLikePayload(source: unknown): boolean {
  const row = obj(source);
  if (!row) return false;
  return !("$metadata" in row || "$workers" in row || "id" in row && "level" in row && "message" in row);
}

function jsonFromMessage(message: string): string | null {
  return extractJson(message, "{") || extractJson(message, "[");
}

function extractJson(message: string, opener: string): string | null {
  let from = 0;
  while (from < message.length) {
    const start = message.indexOf(opener, from);
    if (start < 0) return null;
    const pretty = prettyJson(tryParse(message.slice(start)));
    if (pretty) return pretty;
    from = start + 1;
  }
  return null;
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function prettyJson(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  try {
    return JSON.stringify(value, null, 2).slice(0, 2000);
  } catch {
    return null;
  }
}

function formatFactTime(timestamp: number): string {
  const ms = timestamp > 1e12 ? timestamp : timestamp > 1e9 ? timestamp * 1000 : timestamp;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function pathOf(url: string): string | null {
  if (!url) return null;
  try {
    return new URL(url).pathname;
  } catch {
    return url.startsWith("/") ? url : null;
  }
}

function joinMethodUrl(method: string, url: string): string {
  if (method && url) return `${method} ${url}`;
  return method || url;
}
