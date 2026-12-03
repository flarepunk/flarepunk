import { cfStatus } from "../cf.ts";
import type { Env } from "../env.ts";
import { dataError, openBound } from "./helpers.ts";

// Browser Run (formerly Browser Rendering). Two sources:
//  - REST devtools session list: realtime open sessions.
//  - GraphQL: browserRendering{BindingSessions,BrowserTimeUsage,Api}AdaptiveGroups for the
//    metrics card, and browserRendering{Events,Api}Adaptive for the runs table.
const OPEN_LIMIT = 200;
const RUN_LIMIT = 100;
const ID = /^[A-Za-z0-9_-]+$/;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export type BrowserRange = "24h" | "7d" | "30d";

export type BrowserOverview = {
  binding: string;
  range: BrowserRange;
  open: { count: number; oldestStartedAt: string | null; oldestId: string | null } | null;
  openTruncated: boolean;
  totals: {
    sessions: number | null;
    avgConcurrent: number | null;
    browserMs: number | null;
    quickActions: number | null;
  } | null;
  series: {
    buckets: string[];
    sessions: number[];
    browserMs: number[];
    quickActions: number[];
  } | null;
  error: string | null;
};

export type RunTone = "ok" | "warn" | "fail" | "info";

export type BrowserRun = {
  id: string;
  type: string;
  label: string;
  kind: "session" | "quick";
  worker: string | null;
  target: string | null;
  status: string | null;
  tone: RunTone;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  detail: string | null;
};

export type BrowserRuns = {
  binding: string;
  range: BrowserRange;
  runs: BrowserRun[];
  truncated: boolean;
};

export type BrowserSession = {
  id: string;
  startedAt: string | null;
  endedAt: string | null;
  closeReason: number | null;
  closeReasonText: string | null;
  devtoolsUrl: string | null;
};

type SessionRow = {
  sessionId?: string;
  closeReason?: number;
  closeReasonText?: string;
  connectionStartTime?: number;
  connectionEndTime?: number;
  startTime?: number;
  endTime?: number;
  lastUpdated?: number;
  devtoolsFrontendUrl?: string;
};

type SessionBody = { result?: SessionRow[]; success?: boolean; errors?: unknown[] } | SessionRow[] | null;

type GqlGroup = {
  count?: number;
  avg?: { avgConcurrentSessions?: number };
  sum?: { totalSessionDurationMs?: number };
  dimensions?: { datetimeHour?: string; date?: string };
};

type GqlEvent = {
  sessionId?: string;
  browserStartTime?: string;
  browserEndTime?: string;
  browserCloseReason?: string;
  clientLibrary?: string;
  scriptName?: string;
};

type GqlRequest = {
  requestId?: string;
  endpoint?: string;
  status?: number;
  targetUrl?: string;
  requestStartTime?: string;
  requestEndTime?: string;
  sessionId?: string;
  crawlJobId?: string;
};

type GqlAccounts<T> = { errors?: unknown[]; data?: { viewer?: { accounts?: T[] } } };

type OverviewAccount = { sessions?: GqlGroup[]; time?: GqlGroup[]; quick?: GqlGroup[] };
type RunsAccount = { sessions?: GqlEvent[]; requests?: GqlRequest[] };

const CLOSE_REASONS: Record<string, { label: string; tone: RunTone }> = {
  NormalClosure: { label: "Normal", tone: "ok" },
  BrowserIdle: { label: "Idle timeout", tone: "warn" },
  ChromiumChrashed: { label: "Chromium crashed", tone: "fail" },
  ChromiumCrashed: { label: "Chromium crashed", tone: "fail" },
  ClientClosedEarly: { label: "Client closed", tone: "info" },
  ClientAbnormalClosure: { label: "Client dropped", tone: "warn" },
  ServerAbnormalClosure: { label: "Server dropped", tone: "warn" },
  ClientError: { label: "Client error", tone: "fail" },
  ServerError: { label: "Server error", tone: "fail" },
  WorkerError: { label: "Worker error", tone: "fail" },
  ClientNeverConnected: { label: "Never connected", tone: "fail" },
  BrowserSessionEvicted: { label: "Evicted", tone: "info" },
  UsedBrowserTimeLimitExceeded: { label: "Time limit hit", tone: "warn" },
  Unknown: { label: "Unknown", tone: "info" },
};

const RUN_TYPES: Record<string, string> = {
  browser: "Browser",
  content: "Content",
  crawl: "Crawl",
  json: "JSON",
  markdown: "Markdown",
  pdf: "PDF",
  screenshot: "Screenshot",
  snapshot: "Snapshot",
  accessibilitytree: "Accessibility Tree",
  links: "Links",
  scrape: "Scrape",
};

export function browserBindingId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  if (!id || !ID.test(id) || id.includes("/") || id.includes("?")) return null;
  return id;
}

export function rangeOf(value: unknown): BrowserRange {
  return value === "7d" || value === "30d" ? value : "24h";
}

// Session timestamps arrive as epoch numbers; seconds and milliseconds are both tolerated.
export function epochIso(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const ms = value < 1e11 ? value * 1000 : value;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function sessionOf(row: SessionRow): BrowserSession | null {
  const id = typeof row.sessionId === "string" ? row.sessionId.trim() : "";
  if (!id) return null;
  return {
    id,
    startedAt: epochIso(row.startTime) ?? epochIso(row.connectionStartTime),
    endedAt: epochIso(row.endTime) ?? epochIso(row.connectionEndTime),
    closeReason: typeof row.closeReason === "number" && Number.isFinite(row.closeReason) ? row.closeReason : null,
    closeReasonText: typeof row.closeReasonText === "string" && row.closeReasonText.trim() ? row.closeReasonText.trim() : null,
    devtoolsUrl: typeof row.devtoolsFrontendUrl === "string" && row.devtoolsFrontendUrl ? row.devtoolsFrontendUrl : null,
  };
}

export function partitionSessions(sessions: BrowserSession[]): { open: BrowserSession[]; closed: BrowserSession[] } {
  const open: BrowserSession[] = [];
  const closed: BrowserSession[] = [];
  for (const session of sessions) (session.endedAt ? closed : open).push(session);
  open.sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  closed.sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""));
  return { open, closed };
}

export function sessionRows(body: SessionBody): SessionRow[] {
  if (Array.isArray(body)) return body;
  if (body && Array.isArray(body.result)) return body.result;
  return [];
}

export function windowFor(range: BrowserRange, now: Date): { start: Date; end: Date; hourly: boolean } {
  const span = range === "24h" ? DAY : range === "7d" ? 7 * DAY : 30 * DAY;
  return { start: new Date(now.getTime() - span), end: now, hourly: range === "24h" };
}

// Bucket starts, oldest first, in the same UTC grid Cloudflare groups on.
export function bucketStarts(range: BrowserRange, end: Date): string[] {
  if (range === "24h") {
    const endHour = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate(), end.getUTCHours());
    return Array.from({ length: 24 }, (_, index) => new Date(endHour - (23 - index) * HOUR).toISOString());
  }
  const days = range === "7d" ? 7 : 30;
  const endDay = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
  return Array.from({ length: days }, (_, index) => new Date(endDay - (days - 1 - index) * DAY).toISOString());
}

export function bucketKey(value: string | undefined, hourly: boolean): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const at = new Date(ms);
  const floor = hourly
    ? Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), at.getUTCHours())
    : Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  return new Date(floor).toISOString();
}

export function seriesFrom(rows: GqlGroup[], starts: string[], hourly: boolean, read: (row: GqlGroup) => number): number[] {
  const series = Array(starts.length).fill(0) as number[];
  const index = new Map(starts.map((start, at) => [start, at]));
  for (const row of rows) {
    const key = bucketKey(row.dimensions?.datetimeHour ?? row.dimensions?.date, hourly);
    if (!key) continue;
    const at = index.get(key);
    if (at == null) continue;
    const value = read(row);
    series[at] = (series[at] ?? 0) + (Number.isFinite(value) ? value : 0);
  }
  return series;
}

export function endpointSlug(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  const last = raw.split("/").filter(Boolean).pop() ?? "";
  return last.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function runTypeLabel(slug: string): string {
  return RUN_TYPES[slug] ?? (slug ? slug[0]!.toUpperCase() + slug.slice(1) : "Run");
}

export function closeReason(value: unknown): { label: string; tone: RunTone } {
  const raw = typeof value === "string" ? value.trim() : "";
  const known = CLOSE_REASONS[raw];
  if (known) return known;
  if (!raw || raw === "0" || raw === "-1") return { label: "Unknown", tone: "info" };
  return { label: raw, tone: "info" };
}

export function httpTone(status: number | null): RunTone {
  if (status == null) return "info";
  if (status >= 500) return "fail";
  if (status >= 400) return "warn";
  return "ok";
}

function durationMs(startedAt: string | null, endedAt: string | null): number | null {
  if (!startedAt || !endedAt) return null;
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  return end - start;
}

export function buildRuns(events: GqlEvent[], requests: GqlRequest[]): BrowserRun[] {
  const runs: BrowserRun[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    const id = typeof event.sessionId === "string" ? event.sessionId.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const reason = closeReason(event.browserCloseReason);
    const startedAt = isoOf(event.browserStartTime);
    const endedAt = isoOf(event.browserEndTime);
    runs.push({
      id,
      type: "browser",
      label: runTypeLabel("browser"),
      kind: "session",
      worker: textOf(event.scriptName),
      target: null,
      status: reason.label,
      tone: reason.tone,
      startedAt,
      endedAt,
      durationMs: durationMs(startedAt, endedAt),
      detail: textOf(event.clientLibrary),
    });
  }
  for (const request of requests) {
    const id = typeof request.requestId === "string" ? request.requestId.trim() : "";
    if (!id) continue;
    const slug = endpointSlug(request.endpoint) || "quick";
    const startedAt = isoOf(request.requestStartTime);
    const endedAt = isoOf(request.requestEndTime);
    const status = typeof request.status === "number" && Number.isFinite(request.status) ? request.status : null;
    runs.push({
      id,
      type: slug,
      label: runTypeLabel(slug),
      kind: "quick",
      worker: null,
      target: textOf(request.targetUrl),
      status: status == null ? null : String(status),
      tone: httpTone(status),
      startedAt,
      endedAt,
      durationMs: durationMs(startedAt, endedAt),
      detail: textOf(request.endpoint),
    });
  }
  runs.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
  return runs;
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isoOf(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function sumCount(rows: GqlGroup[]): number {
  return rows.reduce((total, row) => total + finite(row.count), 0);
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function meanOf(rows: GqlGroup[]): number | null {
  const values = rows.map((row) => row.avg?.avgConcurrentSessions).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (values.length === 0) return null;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function sumDuration(rows: GqlGroup[]): number {
  return rows.reduce((total, row) => total + finite(row.sum?.totalSessionDurationMs), 0);
}

function rowsOf<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

export async function route(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
  const action = typeof body.action === "string" ? body.action : request.method === "GET" ? "overview" : "";
  const id = browserBindingId(body.id) ?? browserBindingId(new URL(request.url).searchParams.get("id"));
  if (!id || (action !== "overview" && action !== "runs")) return Response.json({ error: "invalid_input" }, { status: 400 });
  const range = rangeOf(body.range);
  const open = await openBound(request, env, "browser", id);
  if (open instanceof Response) return open;
  const binding = open.resource.name || id;
  try {
    if (action === "runs") return Response.json(await readRuns(open.token, open.accountId, binding, range));
    return Response.json(await readOverview(open.token, open.accountId, binding, range));
  } catch (error) {
    return dataError(error, "browser_unauthorized");
  }
}

async function readOverview(token: string, accountId: string, binding: string, range: BrowserRange): Promise<BrowserOverview> {
  const now = new Date();
  const window = windowFor(range, now);
  // Each source fails on its own: a missing devtools list must not blank the analytics card.
  const [openSessions, metrics] = await Promise.all([
    readOpenSessions(token, accountId).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error: codeOf(error) }),
    ),
    readMetrics(token, accountId, range, window).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error: codeOf(error) }),
    ),
  ]);
  const starts = bucketStarts(range, now);
  return {
    binding,
    range,
    open: openSessions.ok
      ? {
          count: openSessions.value.open.length,
          oldestStartedAt: openSessions.value.open[0]?.startedAt ?? null,
          oldestId: openSessions.value.open[0]?.id ?? null,
        }
      : null,
    openTruncated: openSessions.ok && openSessions.value.truncated,
    totals: metrics.ok
      ? {
          sessions: metrics.value.sessions,
          avgConcurrent: metrics.value.avgConcurrent,
          browserMs: metrics.value.browserMs,
          quickActions: metrics.value.quickActions,
        }
      : null,
    series: metrics.ok
      ? {
          buckets: starts,
          sessions: seriesFrom(metrics.value.sessionRows, starts, window.hourly, (row) => finite(row.count)),
          browserMs: seriesFrom(metrics.value.timeRows, starts, window.hourly, (row) => finite(row.sum?.totalSessionDurationMs)),
          quickActions: seriesFrom(metrics.value.quickRows, starts, window.hourly, (row) => finite(row.count)),
        }
      : null,
    error: openSessions.ok ? (metrics.ok ? null : metrics.error) : openSessions.error,
  };
}

function codeOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "cloudflare_request_failed";
}

async function readOpenSessions(token: string, accountId: string): Promise<{ open: BrowserSession[]; truncated: boolean }> {
  const response = await cfStatus<SessionBody>(
    token,
    "GET",
    `/accounts/${accountId}/browser-rendering/devtools/session?limit=${OPEN_LIMIT}`,
  );
  if (response.status === 401 || response.status === 403) throw new Error("browser_unauthorized");
  if (response.status !== 200) throw new Error("cloudflare_request_failed");
  const rows = sessionRows(response.body);
  const sessions = rows.map(sessionOf).filter((row): row is BrowserSession => row !== null);
  return { open: partitionSessions(sessions).open, truncated: rows.length >= OPEN_LIMIT };
}

async function readMetrics(
  token: string,
  accountId: string,
  range: BrowserRange,
  window: { start: Date; end: Date; hourly: boolean },
): Promise<{
  sessions: number | null;
  avgConcurrent: number | null;
  browserMs: number | null;
  quickActions: number | null;
  sessionRows: GqlGroup[];
  timeRows: GqlGroup[];
  quickRows: GqlGroup[];
}> {
  const bucket = window.hourly ? "datetimeHour" : "date";
  const query = `query BrowserOverview($account: string!, $start: Time!, $end: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      sessions: browserRenderingBindingSessionsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start, datetime_leq: $end }) {
        count
        avg { avgConcurrentSessions }
        dimensions { ${bucket} }
      }
      time: browserRenderingBrowserTimeUsageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start, datetime_leq: $end }) {
        count
        sum { totalSessionDurationMs }
        dimensions { ${bucket} }
      }
      quick: browserRenderingApiAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start, datetime_leq: $end }) {
        count
        dimensions { ${bucket} }
      }
    } }
  }`;
  const response = await cfStatus<GqlAccounts<OverviewAccount>>(
    token,
    "POST",
    "/graphql",
    JSON.stringify({
      query,
      variables: { account: accountId, start: window.start.toISOString(), end: window.end.toISOString() },
    }),
  );
  if (response.status === 401 || response.status === 403) throw new Error("browser_unauthorized");
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || !account) throw new Error("cloudflare_request_failed");
  const sessionRows = rowsOf(account.sessions);
  const timeRows = rowsOf(account.time);
  const quickRows = rowsOf(account.quick);
  return {
    sessions: sumCount(sessionRows),
    avgConcurrent: meanOf(sessionRows),
    browserMs: sumDuration(timeRows),
    quickActions: sumCount(quickRows),
    sessionRows,
    timeRows,
    quickRows,
  };
}

async function readRuns(token: string, accountId: string, binding: string, range: BrowserRange): Promise<BrowserRuns> {
  const window = windowFor(range, new Date());
  const query = `query BrowserRuns($account: string!, $start: Time!, $end: Time!) {
    viewer { accounts(filter: { accountTag: $account }) {
      sessions: browserRenderingEventsAdaptive(limit: ${RUN_LIMIT}, filter: { datetime_geq: $start, datetime_leq: $end }, orderBy: [datetime_DESC]) {
        sessionId
        browserStartTime
        browserEndTime
        browserCloseReason
        clientLibrary
        scriptName
      }
      requests: browserRenderingApiAdaptive(limit: ${RUN_LIMIT}, filter: { datetime_geq: $start, datetime_leq: $end }, orderBy: [datetime_DESC]) {
        requestId
        endpoint
        status
        targetUrl
        requestStartTime
        requestEndTime
        sessionId
        crawlJobId
      }
    } }
  }`;
  const response = await cfStatus<GqlAccounts<RunsAccount>>(
    token,
    "POST",
    "/graphql",
    JSON.stringify({
      query,
      variables: { account: accountId, start: window.start.toISOString(), end: window.end.toISOString() },
    }),
  );
  if (response.status === 401 || response.status === 403) throw new Error("browser_unauthorized");
  const account = response.body?.data?.viewer?.accounts?.[0];
  if (response.status !== 200 || !account) throw new Error("cloudflare_request_failed");
  const events = rowsOf(account.sessions);
  const requests = rowsOf(account.requests);
  return {
    binding,
    range,
    runs: buildRuns(events, requests),
    truncated: events.length >= RUN_LIMIT || requests.length >= RUN_LIMIT,
  };
}
