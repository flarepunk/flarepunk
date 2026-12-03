// Shared fetch seam for per-service client modules. Each service-apis/<kind>.ts
// imports these instead of re-implementing fetch, so the auth/cors/error vocabulary stays
// identical to connect-api.ts.
export function origin(cloudOrigin: string): string {
  return cloudOrigin.replace(/\/$/, "");
}

export async function cloudGet<T>(cloudOrigin: string, path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${origin(cloudOrigin)}${path}`, { credentials: "include", signal });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}

export async function cloudPost<T>(cloudOrigin: string, path: string, body: unknown): Promise<T> {
  const response = await fetch(`${origin(cloudOrigin)}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || "request_failed");
  return data;
}