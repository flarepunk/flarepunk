import { cloudPost, origin } from "./transport.ts";

// Cloudflare Durable Objects client. Mirrors the queue/d1 shape: one POST endpoint with an
// `action` discriminator, plus an abortable POST for the initial health read.
const PATH = "/cloud/v1/connect/services/object";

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

async function post<T>(cloudOrigin: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  if (!signal) return cloudPost<T>(cloudOrigin, PATH, body);
  const response = await fetch(`${origin(cloudOrigin)}${PATH}`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}

export function connectObjectHealth(
  cloudOrigin: string,
  id: string,
  script: string | null,
  signal?: AbortSignal,
): Promise<ObjectHealth> {
  return post<ObjectHealth>(cloudOrigin, { action: "health", id, script: script || undefined }, signal);
}

export function connectObjectObjects(
  cloudOrigin: string,
  id: string,
  next: { script?: string | null; cursor?: string | null; limit?: number },
  signal?: AbortSignal,
): Promise<ObjectPage> {
  return post<ObjectPage>(
    cloudOrigin,
    { action: "objects", id, script: next.script || undefined, cursor: next.cursor || undefined, limit: next.limit ?? 100 },
    signal,
  );
}
