import { cloudPost, origin } from "./transport.ts";

export type BrowserRange = "24h" | "7d" | "30d";
export type RunTone = "ok" | "warn" | "fail" | "info";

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

function post<T>(cloudOrigin: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  if (!signal) return cloudPost<T>(cloudOrigin, "/cloud/v1/connect/services/browser", body);
  return fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/browser`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  }).then(async (response) => {
    const data = (await response.json().catch(() => ({}))) as T & { error?: string };
    if (!response.ok) throw new Error(data.error || "request_failed");
    return data;
  });
}

export function connectBrowserOverview(
  cloudOrigin: string,
  id: string,
  range: BrowserRange,
  signal?: AbortSignal,
): Promise<BrowserOverview> {
  return post<BrowserOverview>(cloudOrigin, { action: "overview", id, range }, signal);
}

export function connectBrowserRuns(
  cloudOrigin: string,
  id: string,
  range: BrowserRange,
  signal?: AbortSignal,
): Promise<BrowserRuns> {
  return post<BrowserRuns>(cloudOrigin, { action: "runs", id, range }, signal);
}
