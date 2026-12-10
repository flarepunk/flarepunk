import { connectPost } from "./transport.ts";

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

function post<T>(body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  return connectPost<T>("/connect/services/queue", body, signal);
}

export function connectQueueHealth(id: string, signal?: AbortSignal): Promise<QueueHealth> {
  return post<QueueHealth>({ action: "health", id }, signal);
}

export function connectQueuePause(id: string, paused: boolean): Promise<{ paused: boolean }> {
  return post<{ paused: boolean }>({ action: "pause", id, paused });
}

export function connectQueueRetention(id: string, seconds: number): Promise<{ seconds: number }> {
  return post<{ seconds: number }>({ action: "retention", id, seconds });
}

export function connectQueueDelay(id: string, seconds: number): Promise<{ seconds: number }> {
  return post<{ seconds: number }>({ action: "delay", id, seconds });
}

export function connectQueuePurge(id: string): Promise<{ ok: boolean }> {
  return post<{ ok: boolean }>({ action: "purge", id });
}
