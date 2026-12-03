import { cloudPost, origin } from "./transport.ts";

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

export type D1RestoreResult = {
  bookmark: string | null;
  previousBookmark: string | null;
  message: string | null;
};

function post<T>(cloudOrigin: string, body: Record<string, unknown>): Promise<T> {
  return cloudPost<T>(cloudOrigin, "/cloud/v1/connect/services/d1", body);
}

export async function connectD1Health(cloudOrigin: string, id: string, signal?: AbortSignal): Promise<D1Health> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/d1`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "health", id }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as D1Health & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}

export function connectD1Replication(cloudOrigin: string, id: string, mode: D1Replication): Promise<{ mode: D1Replication }> {
  return post<{ mode: D1Replication }>(cloudOrigin, { action: "replication", id, mode });
}

export function connectD1Bookmark(cloudOrigin: string, id: string, timestamp?: string): Promise<{ bookmark: string | null; timestamp: string | null }> {
  return post(cloudOrigin, { action: "bookmark", id, timestamp: timestamp || undefined });
}

export function connectD1Restore(cloudOrigin: string, id: string, next: { timestamp?: string; bookmark?: string }): Promise<D1RestoreResult> {
  return post<D1RestoreResult>(cloudOrigin, { action: "restore", id, ...next });
}
