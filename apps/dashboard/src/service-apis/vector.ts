import { origin } from "./transport.ts";

export type Percentile = "p50" | "p75" | "p95";

export type VectorHealth = {
  name: string;
  id: string;
  description: string | null;
  dimensions: number | null;
  metric: string | null;
  preset: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
  vectorCount: number | null;
  processedUpTo: string | null;
  storage: { vectors: number | null; storedDimensions: number | null; bars: number[] } | null;
  queries24h: {
    ok: number[];
    client: number[];
    server: number[];
    total: number;
    prior: number | null;
    servedVectors: number;
    queriedDimensions: number;
  } | null;
  writes24h: { ops: number[]; total: number; added: number; deleted: number; failed: number } | null;
  errors24h: {
    client: { total: number; bars: number[]; prior: number | null };
    server: { total: number; bars: number[]; prior: number | null };
  } | null;
  latency24h: {
    p50: number | null;
    p75: number | null;
    p95: number | null;
    bars: Record<Percentile, (number | null)[]>;
  } | null;
};

export async function connectVectorHealth(cloudOrigin: string, id: string, signal?: AbortSignal): Promise<VectorHealth> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/vector`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "health", id }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as VectorHealth & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}
