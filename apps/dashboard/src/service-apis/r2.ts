import { connectPost } from "./transport.ts";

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

function post<T>(body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  return connectPost<T>("/connect/services/r2", body, signal);
}

export function connectR2Health(id: string, signal?: AbortSignal): Promise<R2Health> {
  return post<R2Health>({ action: "health", id }, signal);
}

export function connectR2Managed(
  id: string,
  enabled: boolean,
): Promise<{ enabled: boolean; domain: string | null }> {
  return post({ action: "managed", id, enabled });
}
