// The one path to the Cloudflare API for the provisioner: every call takes the injected fetch, the user's access token,
// an /accounts path and an init. Tests inject a fetch and never reach the network.
//
// The trailing dot on the host is the same host, but it misses the Worker subrequest rewrite onto this Worker's own
// account, so the caller's bearer token is used as sent (same trick as cf-account.ts).
import type { FetchLike } from "./types.ts";

const API = "https://api.cloudflare.com./client/v4";

export async function cf(fetchImpl: FetchLike, token: string, path: string, init: RequestInit = {}): Promise<Response> {
  if (!path.startsWith("/")) throw new Error("invalid_path");
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return fetchImpl(`${API}${path}`, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(15000) });
}

/** `cf` plus a JSON body that is only trusted when the response is ok. Never throws on a 4xx/5xx. */
export async function cfJson<T>(fetchImpl: FetchLike, token: string, path: string, init: RequestInit = {}): Promise<{ status: number; result: T | null }> {
  const response = await cf(fetchImpl, token, path, init);
  const body = (await response.json().catch(() => null)) as { result?: T } | null;
  return { status: response.status, result: response.ok && body ? (body.result ?? null) : null };
}

export function jsonBody(value: unknown): RequestInit {
  return { headers: { "content-type": "application/json" }, body: JSON.stringify(value) };
}
