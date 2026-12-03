import { cloudFetch, type Env } from "./env.ts";

const COOKIE = "fp_connect";
const TTL_MS = 15 * 60 * 1000;
const MAX_IMAGE = 1_500_000;

const inflight = new Map<string, Promise<ArrayBuffer | null>>();

type ScanUrl = { href?: string; script?: string; env?: string; enabled?: boolean };
type Scan = { primary?: string; urls?: ScanUrl[] };
type Status = { status?: string; scriptName?: string | null };

export async function handlePreview(request: Request, env: Env): Promise<Response> {
  const cookie = connectCookie(request);
  if (!cookie) return missing();
  const status = await cloudJson<Status>(env, cookie, "/cloud/v1/connect/status");
  const scriptName = status?.status === "connected" ? status.scriptName ?? "" : "";
  if (!scriptName) return missing();
  const previewName = new URL(request.url).searchParams.get("preview") ?? "";
  const slug = previewName && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(previewName) ? previewName : "";
  if (previewName && !slug) return missing(400);
  const key = await sha256(`${cookie}\n${scriptName}\n${slug || "production"}`);
  const href = slug ? await previewHref(env, cookie, slug) : await productionHref(env, cookie);
  if (!href) return missing();
  const live = await probe(href);
  const cached = await env.PREVIEWS.get(key);
  if (live !== null && live >= 400) {
    if (cached) await env.PREVIEWS.delete(key);
    return missing(live);
  }
  if (cached && fresh(cached)) return jpeg(cached.body);
  if (cached) await env.PREVIEWS.delete(key);
  if (live === null) return missing(502);
  const bytes = await once(key, () => capture(env, key, href));
  if (!bytes) return missing();
  return jpeg(bytes);
}

function once(key: string, run: () => Promise<ArrayBuffer | null>): Promise<ArrayBuffer | null> {
  const pending = inflight.get(key);
  if (pending) return pending;
  const work = run().finally(() => inflight.delete(key));
  inflight.set(key, work);
  return work;
}

async function capture(env: Env, key: string, href: string): Promise<ArrayBuffer | null> {
  try {
    const shot = await env.BROWSER.quickAction("screenshot", {
      url: href,
      viewport: { width: 1200, height: 675 },
      screenshotOptions: { type: "jpeg", quality: 60 },
      gotoOptions: { waitUntil: "networkidle2", timeout: 15000 },
      actionTimeout: 20000,
      bestAttempt: true,
      cacheTTL: 0,
    });
    const type = shot.headers.get("content-type") ?? "";
    if (!shot.ok || !type.startsWith("image/")) return null;
    const bytes = await shot.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE) return null;
    await env.PREVIEWS.put(key, bytes, {
      httpMetadata: { contentType: "image/jpeg" },
      customMetadata: { storedAt: new Date().toISOString() },
    });
    return bytes;
  } catch {
    return null;
  }
}

async function productionHref(env: Env, cookie: string): Promise<string | null> {
  const scan = await cloudJson<Scan>(env, cookie, "/cloud/v1/connect/architecture");
  return scan ? firstPublic(scan) : null;
}

async function previewHref(env: Env, cookie: string, slug: string): Promise<string | null> {
  const resolved = await cloudJson<{ href?: string }>(env, cookie, `/cloud/v1/connect/previews/resolve?name=${encodeURIComponent(slug)}`);
  return publicHttps(resolved?.href ?? "");
}

function firstPublic(scan: Scan): string | null {
  const primary = scan.primary ?? "";
  const items = (scan.urls ?? []).filter((item) => !item.script || item.script === primary);
  const production = items.filter((item) => !item.env || item.env === "Production");
  return firstEnabled(production) ?? firstEnabled(items);
}

function firstEnabled(items: ScanUrl[]): string | null {
  for (const item of items) {
    if (item.enabled === false) continue;
    const href = publicHttps(item.href ?? "");
    if (href) return href;
  }
  return null;
}

function publicHttps(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.port && url.port !== "443") return null;
  const host = url.hostname.toLowerCase();
  if (!host || host.includes("*") || host.includes(":") || host === "localhost" || host.endsWith(".localhost")) return null;
  if (host.endsWith(".local") || host.endsWith(".internal")) return null;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  url.hash = "";
  return url.toString();
}

async function probe(href: string): Promise<number | null> {
  try {
    const response = await fetch(href, { redirect: "follow", signal: AbortSignal.timeout(8000) });
    await response.body?.cancel();
    return response.status;
  } catch {
    return null;
  }
}

function fresh(object: R2Object): boolean {
  const storedAt = Date.parse(object.customMetadata?.storedAt ?? "");
  return !Number.isNaN(storedAt) && Date.now() - storedAt < TTL_MS;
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

function jpeg(body: BodyInit): Response {
  return new Response(body, {
    headers: {
      "content-type": "image/jpeg",
      "cache-control": "private, no-store",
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
