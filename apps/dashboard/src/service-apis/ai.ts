import { connectPost } from "./transport.ts";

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

export function connectAiHealth(id: string, signal?: AbortSignal): Promise<AiHealth> {
  return connectPost<AiHealth>("/connect/services/ai", { action: "health", id }, signal);
}
