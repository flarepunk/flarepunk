import { connectPost } from "./transport.ts";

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

function post<T>(body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  return connectPost<T>("/connect/services/d1", body, signal);
}

export function connectD1Health(id: string, signal?: AbortSignal): Promise<D1Health> {
  return post<D1Health>({ action: "health", id }, signal);
}

export function connectD1Replication(id: string, mode: D1Replication): Promise<{ mode: D1Replication }> {
  return post<{ mode: D1Replication }>({ action: "replication", id, mode });
}

export function connectD1Bookmark(id: string, timestamp?: string): Promise<{ bookmark: string | null; timestamp: string | null }> {
  return post({ action: "bookmark", id, timestamp: timestamp || undefined });
}

export function connectD1Restore(id: string, next: { timestamp?: string; bookmark?: string }): Promise<D1RestoreResult> {
  return post<D1RestoreResult>({ action: "restore", id, ...next });
}
