import { connectPost } from "./transport.ts";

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

function post<T>(body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  return connectPost<T>("/connect/services/browser", body, signal);
}

export function connectBrowserOverview(
  id: string,
  range: BrowserRange,
  signal?: AbortSignal,
): Promise<BrowserOverview> {
  return post<BrowserOverview>({ action: "overview", id, range }, signal);
}

export function connectBrowserRuns(
  id: string,
  range: BrowserRange,
  signal?: AbortSignal,
): Promise<BrowserRuns> {
  return post<BrowserRuns>({ action: "runs", id, range }, signal);
}
