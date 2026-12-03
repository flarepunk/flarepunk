// A Worker subrequest to api.cloudflare.com is rewritten onto this Worker's account.
// The trailing dot is the same host, but it misses that rewrite, so the bearer token is used as sent.
const API = "https://api.cloudflare.com./client/v4";

export async function accountCall(
  token: string,
  method: string,
  path: string,
  body?: BodyInit,
  contentType?: string,
  extra?: HeadersInit,
  signal?: AbortSignal,
): Promise<Response> {
  if (!path.startsWith("/accounts/")) throw new Error("invalid_input");
  const headers = new Headers({ authorization: `Bearer ${token}` });
  if (contentType) headers.set("content-type", contentType);
  if (extra) new Headers(extra).forEach((value, key) => headers.set(key, value));
  return fetch(`${API}${path}`, {
    method,
    headers,
    body,
    signal: signal ?? AbortSignal.timeout(15000),
  });
}

type ErrorBody = { success?: boolean; errors?: { code?: number; message?: string }[] } | null;

export async function accountBody<T>(token: string, method: string, path: string, body: unknown, denied: string, cursor = false): Promise<T> {
  const response = await accountCall(token, method, path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? undefined : "application/json");
  const parsed = (await response.json().catch(() => null)) as T & ErrorBody;
  if (!response.ok || parsed?.success === false) {
    if (response.status === 401 || response.status === 403) throw new Error(denied);
    if (cursor && response.status === 400) throw new Error("cursor_expired");
    throw new Error("cloudflare_request_failed");
  }
  return parsed;
}

export async function accountJson<T>(token: string, method: string, path: string, body: unknown, denied: string, cursor = false): Promise<T> {
  const parsed = await accountBody<{ result?: T }>(token, method, path, body, denied, cursor);
  return parsed?.result as T;
}

export async function readCapped(response: Response, cap: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(), truncated: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;
    if (total + value.byteLength > cap) {
      const keep = cap - total;
      if (keep > 0) chunks.push(value.slice(0, keep));
      total = cap;
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

export function utf8Text(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}
