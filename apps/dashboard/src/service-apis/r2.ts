import { cloudPost, origin } from "./transport.ts";

export type R2Health = {
  name: string;
  id: string;
  createdAt: string | null;
  location: string | null;
  jurisdiction: string | null;
  storageClass: string | null;
  objectCount: number | null;
  payloadSize: number | null;
  accountSizeBytes: number | null;
  ops24h: { classA: number[]; classB: number[]; errors: number[] } | null;
  errors24h: { total: number; user: number; internal: number } | null;
  month: { classA: number | null; classB: number | null } | null;
  publicDev: { enabled: boolean; domain: string | null } | null;
};

function post<T>(cloudOrigin: string, body: Record<string, unknown>): Promise<T> {
  return cloudPost<T>(cloudOrigin, "/cloud/v1/connect/services/r2", body);
}

export async function connectR2Health(cloudOrigin: string, id: string, signal?: AbortSignal): Promise<R2Health> {
  const response = await fetch(`${origin(cloudOrigin)}/cloud/v1/connect/services/r2`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "health", id }),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as R2Health & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}

export function connectR2Managed(
  cloudOrigin: string,
  id: string,
  enabled: boolean,
): Promise<{ enabled: boolean; domain: string | null }> {
  return post(cloudOrigin, { action: "managed", id, enabled });
}
