import { cloudPost, origin } from "./transport.ts";

export type QueueProducer = { name: string; type: "worker" | "r2_bucket" };
export type QueueConsumerType = "worker" | "http_pull";
export type QueueConsumer = {
  name: string;
  type: QueueConsumerType;
  batchSize: number | null;
  maxRetries: number | null;
  deadLetterQueue: string | null;
};

export type QueueHealth = {
  name: string;
  id: string;
  createdAt: string | null;
  jurisdiction: string | null;
  producers: QueueProducer[];
  consumer: QueueConsumer | null;
  deliveryPaused: boolean | null;
  deliveryDelaySeconds: number | null;
  retentionSeconds: number | null;
  backlog: { messages: number | null; bytes: number | null; oldestAt: string | null } | null;
  ops24h: { writes: number[]; reads: number[]; deletes: number[]; failed: number[]; dlq: number[] } | null;
  retries24h: number | null;
  lagMs: number | null;
  billableToday: number | null;
};

function post<T>(cloudOrigin: string, body: Record<string, unknown>): Promise<T> {
  return cloudPost<T>(cloudOrigin, "/cloud/v1/connect/services/queue", body);
}

export async function connectQueueHealth(cloudOrigin: string, id: string, signal?: AbortSignal): Promise<QueueHealth> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/queue`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "health", id }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as QueueHealth & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}

export function connectQueuePause(cloudOrigin: string, id: string, paused: boolean): Promise<{ paused: boolean }> {
  return post<{ paused: boolean }>(cloudOrigin, { action: "pause", id, paused });
}

export function connectQueueRetention(cloudOrigin: string, id: string, seconds: number): Promise<{ seconds: number }> {
  return post<{ seconds: number }>(cloudOrigin, { action: "retention", id, seconds });
}

export function connectQueueDelay(cloudOrigin: string, id: string, seconds: number): Promise<{ seconds: number }> {
  return post<{ seconds: number }>(cloudOrigin, { action: "delay", id, seconds });
}

export function connectQueuePurge(cloudOrigin: string, id: string): Promise<{ ok: boolean }> {
  return post<{ ok: boolean }>(cloudOrigin, { action: "purge", id });
}
