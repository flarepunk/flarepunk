import { connectPost } from "./transport.ts";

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

export function connectKvHealth(id: string, signal?: AbortSignal): Promise<KvHealth> {
  return connectPost<KvHealth>("/connect/services/kv", { action: "health", id }, signal);
}
