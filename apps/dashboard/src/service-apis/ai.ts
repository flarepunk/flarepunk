import { origin } from "./transport.ts";

export type AiModelUsage = {
  id: string;
  task: string | null;
  requests: number;
  neurons: number;
};

export type AiHealth = {
  binding: string;
  accountId: string;
  status: "ok" | "unavailable";
  today: { neurons: number } | null;
  last24h: {
    requests: number;
    requestsPrior: number;
    tokensIn: number;
    tokensOut: number;
    neurons: number;
    bars: number[];
  } | null;
  models: AiModelUsage[] | null;
  allowance: { neuronsPerDay: number; pricePer1k: number };
};

export async function connectAiHealth(cloudOrigin: string, id: string, signal?: AbortSignal): Promise<AiHealth> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/ai`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "health", id }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as AiHealth & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}
