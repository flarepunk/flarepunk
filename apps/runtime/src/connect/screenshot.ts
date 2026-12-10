// Screenshots of a Project's live site for the dashboard's preview cards.
//
// The capture URL is always resolved server-side — the infra map for production, the preview resolver for a slug — and
// never taken from the request: the request only names a preview.
//
// Cache rules (contract): KV `shot:<sha256(scriptName + "\n" + (slug || "production"))>` holds the JPEG bytes with a
// 24 h TTL and metadata `{ capturedAt, sha256, href }`. A value older than 6 h is served stale while the refresh runs in
// ctx.waitUntil. The bytes are written only when the sha256 changed, which keeps re-captures to one per key per 6 h and
// KV writes far below 1,000 a day. One capture runs per key at a time (an in-isolate map plus a short KV lease, best
// effort). Browser Run 429 (the free plan's daily browser minutes) or a timeout serves the cached copy, or a 404 the
// dashboard renders as its skeleton.
import { sha256, sha256Bytes } from "../crypto.ts";
import type { Env } from "../env.ts";

export type ShotMetadata = { capturedAt: string; sha256: string; href: string };

/** A frame older than this is served stale while it refreshes. */
export const STALE_MS = 6 * 60 * 60 * 1000;
const TTL_SECONDS = 86_400;
const LOCK_TTL_SECONDS = 60;
const MAX_IMAGE = 1_500_000;

const inflight = new Map<string, Promise<ArrayBuffer | null>>();

export async function shotKey(scriptName: string, slug: string): Promise<string> {
  return `shot:${await sha256(`${scriptName}\n${slug || "production"}`)}`;
}

/**
 * `resolveHref` is called only when a capture is actually needed, so a fresh cache hit never touches the Cloudflare API.
 * Returns image bytes, or `404 { error: "no_screenshot" }`.
 */
export async function previewScreenshot(
  env: Env,
  scriptName: string,
  slug: string,
  resolveHref: () => Promise<string | null>,
  ctx?: ExecutionContext,
): Promise<Response> {
  const key = await shotKey(scriptName, slug);
  const cached = await env.CACHE.getWithMetadata<ShotMetadata>(key, "arrayBuffer");
  const bytes = cached.value && cached.value.byteLength > 0 ? cached.value : null;

  if (bytes) {
    if (!fresh(cached.metadata)) {
      const refresh = refreshShot(env, key, resolveHref);
      if (ctx) ctx.waitUntil(refresh);
      else await refresh;
    }
    return jpeg(bytes);
  }

  // A miss must never be a 500: the dashboard draws a 404 as its skeleton and tries again on the next load. KV writes
  // (the lease, the infra cache behind resolveHref) can fail under the per-key write limit or the daily quota.
  try {
    const href = await resolveHref();
    if (!href) return noScreenshot();
    const captured = await captureOnce(env, key, href);
    return captured ? jpeg(captured) : noScreenshot();
  } catch (error) {
    console.error("preview_screenshot_failed", error instanceof Error ? error.message : "unknown");
    return noScreenshot();
  }
}

async function refreshShot(env: Env, key: string, resolveHref: () => Promise<string | null>): Promise<void> {
  try {
    const href = await resolveHref();
    if (href) await captureOnce(env, key, href);
  } catch {
    // A failed background refresh leaves the stale frame in place; the next request tries again.
  }
}

/** One capture per key inside the isolate; the KV lease below covers the cross-isolate case. */
function captureOnce(env: Env, key: string, href: string): Promise<ArrayBuffer | null> {
  const pending = inflight.get(key);
  if (pending) return pending;
  const work = capture(env, key, href).finally(() => inflight.delete(key));
  inflight.set(key, work);
  return work;
}

async function capture(env: Env, key: string, href: string): Promise<ArrayBuffer | null> {
  // BROWSER is optional: a self-hosted runtime without Browser Run answers `no_screenshot` instead of failing.
  if (!env.BROWSER) return null;
  if (!(await acquireLock(env, key))) return null;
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
    if (!shot.ok) {
      await shot.body?.cancel();
      return null;
    }
    if (!(shot.headers.get("content-type") ?? "").startsWith("image/")) {
      await shot.body?.cancel();
      return null;
    }
    const bytes = await shot.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE) return null;
    // The frame is served even when caching it fails; the next request captures again.
    await store(env, key, bytes, href).catch((error) => {
      console.error("preview_screenshot_store_failed", error instanceof Error ? error.message : "unknown");
    });
    return bytes;
  } catch {
    return null;
  } finally {
    await env.CACHE.delete(lockKey(key)).catch(() => undefined);
  }
}

async function store(env: Env, key: string, bytes: ArrayBuffer, href: string): Promise<void> {
  const digest = await sha256Bytes(bytes);
  const current = await env.CACHE.getWithMetadata<ShotMetadata>(key, "arrayBuffer");
  if (current.metadata?.sha256 === digest) return;
  await env.CACHE.put(key, bytes, {
    expirationTtl: TTL_SECONDS,
    metadata: { capturedAt: new Date().toISOString(), sha256: digest, href } satisfies ShotMetadata,
  });
}

/** Best-effort cross-isolate lease: a second isolate that sees the lock skips the capture instead of doubling it. */
async function acquireLock(env: Env, key: string): Promise<boolean> {
  const lease = lockKey(key);
  try {
    if (await env.CACHE.get(lease)) return false;
    await env.CACHE.put(lease, "1", { expirationTtl: LOCK_TTL_SECONDS });
  } catch {
    // KV write limits (1/s per key, the daily quota) make the lease best effort; proceed without it.
  }
  return true;
}

function lockKey(key: string): string {
  return `shotlock:${key}`;
}

function fresh(metadata: ShotMetadata | null): boolean {
  const at = Date.parse(metadata?.capturedAt ?? "");
  return !Number.isNaN(at) && Date.now() - at < STALE_MS;
}

function jpeg(bytes: ArrayBuffer): Response {
  return new Response(bytes, {
    headers: {
      "content-type": "image/jpeg",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function noScreenshot(): Response {
  return Response.json({ error: "no_screenshot" }, { status: 404, headers: { "cache-control": "private, no-store" } });
}
