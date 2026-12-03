import { cloudFetch, type Env } from "./env.ts";

const COOKIE = "fp_connect";
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_IMAGE = 500_000;
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

const inflight = new Map<string, Promise<{ bytes: ArrayBuffer; type: string } | null>>();

type Status = { status?: string; scriptName?: string | null };

export async function handleIcon(request: Request, env: Env): Promise<Response> {
  const cookie = connectCookie(request);
  if (!cookie) return missing();
  const status = await cloudJson<Status>(env, cookie, "/cloud/v1/connect/status");
  const selected = status?.status === "connected" ? status.scriptName ?? "" : "";
  if (!selected) return missing();
  const requested = new URL(request.url).searchParams.get("script") ?? "";
  if (requested && !SCRIPT_NAME.test(requested)) return missing(400);
  const scriptName = requested || selected;
  if (!SCRIPT_NAME.test(scriptName)) return missing(400);
  const key = await sha256(`${cookie}\nicon\n${scriptName}`);
  const cached = await env.PREVIEWS.get(key);
  if (cached && fresh(cached)) return image(cached.body, cached.httpMetadata?.contentType);
  if (cached) await env.PREVIEWS.delete(key);
  const fetched = await once(key, () => pull(env, cookie, key, scriptName));
  if (!fetched) return missing();
  return image(fetched.bytes, fetched.type);
}

function once(key: string, run: () => Promise<{ bytes: ArrayBuffer; type: string } | null>): Promise<{ bytes: ArrayBuffer; type: string } | null> {
  const pending = inflight.get(key);
  if (pending) return pending;
  const work = run().finally(() => inflight.delete(key));
  inflight.set(key, work);
  return work;
}

async function pull(env: Env, cookie: string, key: string, scriptName: string): Promise<{ bytes: ArrayBuffer; type: string } | null> {
  try {
    const response = await cloudFetch(env, `/cloud/v1/connect/icon?script=${encodeURIComponent(scriptName)}`, { headers: { cookie } });
    if (!response.ok) return null;
    const type = imageType(response.headers.get("content-type") ?? "");
    if (!type) return null;
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE) return null;
    await env.PREVIEWS.put(key, bytes, {
      httpMetadata: { contentType: type },
      customMetadata: { storedAt: new Date().toISOString() },
    });
    return { bytes, type };
  } catch {
    return null;
  }
}

async function cloudJson<T>(env: Env, cookie: string, path: string): Promise<T | null> {
  try {
    const response = await cloudFetch(env, path, { headers: { cookie } });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

function connectCookie(request: Request): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name !== COOKIE) continue;
    const value = rest.join("=");
    return value ? `${COOKIE}=${value}` : null;
  }
  return null;
}

function fresh(object: R2Object): boolean {
  const storedAt = Date.parse(object.customMetadata?.storedAt ?? "");
  return !Number.isNaN(storedAt) && Date.now() - storedAt < TTL_MS;
}

function imageType(value: string): string | null {
  const type = value.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "image/svg+xml" || type === "image/x-icon" || type === "image/vnd.microsoft.icon") return type;
  if (type.startsWith("image/")) return type;
  return null;
}

function image(body: BodyInit, type?: string): Response {
  return new Response(body, {
    headers: {
      "content-type": imageType(type ?? "") ?? "image/png",
      "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff",
    },
  });
}

function missing(status = 404): Response {
  const code = status >= 400 && status <= 599 ? status : 502;
  return new Response(null, { status: code, headers: { "cache-control": "private, no-store" } });
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
