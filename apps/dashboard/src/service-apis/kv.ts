import { origin } from "./transport.ts";

export type KvHealth = {
  name: string;
  id: string;
  createdAt: string | null;
  keyCount: number | null;
  byteCount: number | null;
  accountKeyCount: number | null;
  accountByteCount: number | null;
  ops24h: { reads: number[]; writes: number[]; deletes: number[]; lists: number[]; failed: number[] | null } | null;
  opsToday: { reads: number; writes: number; deletes: number; lists: number } | null;
  opsPrior: { reads: number; writes: number; deletes: number; lists: number } | null;
  failures24h: { total: number; bars: number[]; prior: number | null; latest: string | null } | null;
  readHit24h: { rate: number | null; bars: number[]; prior: number | null; latencyMs: number | null } | null;
};

export async function connectKvHealth(cloudOrigin: string, id: string, signal?: AbortSignal): Promise<KvHealth> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/kv`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "health", id }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as KvHealth & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}
