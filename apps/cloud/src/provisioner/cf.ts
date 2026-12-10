// The one path to the Cloudflare API for the provisioner: every call takes the injected fetch, the user's access token,
// an /accounts path and an init. Tests inject a fetch and never reach the network.
//
// The trailing dot on the host is the same host, but it misses the Worker subrequest rewrite onto this Worker's own
// account, so the caller's bearer token is used as sent (same trick as cf-account.ts).
import { ProvisionError, type FetchLike } from "./types.ts";

const API = "https://api.cloudflare.com./client/v4";
/** Cloudflare serves at most 100 items per list page, so a complete list of ours is well inside this bound. */
const MAX_PAGES = 50;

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

/**
 * Every item of one Cloudflare list endpoint, page by page. `result_info` decides when the walk is done (a short page,
 * `page >= total_pages`), so a caller never reads a first page as a complete list.
 *
 * Two real behaviours are handled: the Workers scripts list answers with everything whatever `page` says (a page that
 * adds nothing new ends the walk), and a page that stays full for MAX_PAGES without repeating itself is refused rather
 * than truncated. Truncation would let `inspect` call an existing resource "missing" and create a second copy of it.
 */
export async function cfList<T>(fetchImpl: FetchLike, token: string, path: string, perPage = 100): Promise<T[]> {
  if (!path.startsWith("/")) throw new Error("invalid_path");
  const separator = path.includes("?") ? "&" : "?";
  const seen = new Set<string>();
  const items: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const response = await cf(fetchImpl, token, `${path}${separator}page=${page}&per_page=${perPage}`);
    const body = (await response.json().catch(() => null)) as { result?: unknown; result_info?: ResultInfo | null } | null;
    if (!response.ok || !body) throw new ProvisionError("resource_list_failed", 502);
    const batch = Array.isArray(body.result) ? (body.result as T[]) : [];
    let added = 0;
    for (const entry of batch) {
      const key = JSON.stringify(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(entry);
      added += 1;
    }
    const info = body.result_info ?? null;
    if (batch.length < (count(info?.per_page) ?? perPage)) return items;
    if (!added) return items;
    const totalPages = count(info?.total_pages);
    if (totalPages !== null && (count(info?.page) ?? page) >= totalPages) return items;
  }
  throw new ProvisionError("resource_list_incomplete", 502);
}

type ResultInfo = { page?: unknown; per_page?: unknown; total_pages?: unknown };

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function jsonBody(value: unknown): RequestInit {
  return { headers: { "content-type": "application/json" }, body: JSON.stringify(value) };
}
