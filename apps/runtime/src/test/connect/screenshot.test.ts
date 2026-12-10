// `/connect/preview`: the capture URL comes from the infra map, the JPEG is cached in KV under `shot:<key>`, a value
// older than 6 h is served stale while ctx.waitUntil refreshes it, unchanged bytes are not rewritten, and Browser Run
// 429 falls back to the cache. Fake Browser Run via env.BROWSER; real SQL via the runtime migrations.
import assert from "node:assert/strict";
import { test } from "node:test";
import { base64url, randomToken, sha256, sha256Bytes } from "../../crypto.ts";
import type { Env } from "../../env.ts";
import worker from "../../index.ts";
import { writeInfraDocument } from "../../connect/infra-cache.ts";
import { STALE_MS, shotKey } from "../../connect/screenshot.ts";
import { sealGrantTokens } from "../../grant.ts";
import { createFakeKv, createRuntimeD1, type FakeKv } from "../fake-d1.ts";

const ORIGIN = "https://app.example.com";
const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";
const FIELD_KEY = base64url(new Uint8Array(32).fill(9));
const SUBJECT = "cf:user-1";
const SITE = "https://shop.example.com";
/** `publicHttps` normalizes a bare host to a trailing slash. */
const SITE_URL = new URL(SITE).toString();

type BrowserCall = { action: string; url: string };
type Harness = { env: Env; kv: FakeKv; bearer: string; browserCalls: BrowserCall[] };

async function harness(browser: (call: BrowserCall) => Response | Promise<Response>): Promise<Harness> {
  const { db, sqlite } = createRuntimeD1();
  const accessExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const sealed = await sealGrantTokens(FIELD_KEY, { refreshToken: "refresh-1", accessToken: "access-1", accessExpiresAt });
  sqlite
    .prepare(
      "INSERT INTO grant (id, cf_user_id, account_id, scopes, refresh_token_enc, access_token_enc, access_expires_at, updated_at) VALUES (1, 'user-1', 'account-1', 'd1.read', ?, ?, ?, ?)",
    )
    .run(sealed.refreshTokenEnc, sealed.accessTokenEnc, accessExpiresAt, new Date().toISOString());
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES (?, 'owner', ?)").run(SUBJECT, new Date().toISOString());
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('installation_id', 'installation-1')").run();
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('selected_script', 'shop')").run();
  const bearer = randomToken();
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(await sha256(bearer), SUBJECT, new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString());

  const browserCalls: BrowserCall[] = [];
  const fakeBrowser = {
    quickAction: async (action: string, options: { url: string }) => {
      const call = { action, url: options.url };
      browserCalls.push(call);
      return browser(call);
    },
  };
  const kv = createFakeKv();
  const env = {
    DB: db,
    CACHE: kv.kv,
    BROWSER: fakeBrowser,
    FIELD_KEY,
    INSTALLATION_ID: "installation-1",
    DASHBOARD_ORIGINS: ORIGIN,
  } as unknown as Env;
  // The production URL the capture must use comes from the infra map, exactly like /connect/architecture writes it.
  await writeInfraDocument(env, "account-1", "shop", {
    graphVersion: 6,
    partial: false,
    primary: "shop",
    previewOnly: false,
    modifiedOn: null,
    version: null,
    deployedOn: null,
    urls: [{ label: "shop", href: SITE, script: "shop", env: "Production", enabled: true }],
    routes: [],
    workers: [],
    database: null,
    databases: [],
  } as never);
  return { env, kv, bearer, browserCalls };
}

function shot(body: BodyInit | null, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "image/jpeg" } });
}

async function request(h: Harness, path = "/connect/preview", pending: Promise<unknown>[] = []): Promise<Response> {
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
  return worker.fetch(
    new Request(`${RUNTIME_URL}${path}`, { headers: { authorization: `Bearer ${h.bearer}`, origin: ORIGIN } }),
    h.env,
    ctx,
  );
}

async function cacheShot(h: Harness, bytes: ArrayBuffer, capturedAt: string): Promise<string> {
  const key = await shotKey("shop", "");
  await h.kv.kv.put(key, bytes, {
    expirationTtl: 86_400,
    metadata: { capturedAt, sha256: await sha256Bytes(bytes), href: SITE },
  });
  // Only the writes the request makes are interesting; forget the seeding write.
  h.kv.puts.length = 0;
  return key;
}

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

function text(buffer: ArrayBuffer): string {
  return new TextDecoder().decode(buffer);
}

test("a fresh cached screenshot is served without a capture", async () => {
  const h = await harness(() => shot(bytes("jpeg-cached")));
  await cacheShot(h, bytes("jpeg-cached"), new Date().toISOString());
  const pending: Promise<unknown>[] = [];
  const response = await request(h, "/connect/preview", pending);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  assert.equal(text(await response.arrayBuffer()), "jpeg-cached");
  assert.equal(h.browserCalls.length, 0, "no capture on a fresh hit");
  assert.deepEqual(pending, [], "no background refresh on a fresh hit");
});

test("a stale screenshot is served while the refresh runs in ctx.waitUntil", async () => {
  const h = await harness(() => shot(bytes("jpeg-new")));
  const key = await cacheShot(h, bytes("jpeg-old"), new Date(Date.now() - STALE_MS - 60_000).toISOString());
  const pending: Promise<unknown>[] = [];
  const response = await request(h, "/connect/preview", pending);
  assert.equal(text(await response.arrayBuffer()), "jpeg-old", "the stale frame is what the dashboard gets");
  assert.equal(pending.length, 1, "the refresh is handed to waitUntil");
  await Promise.all(pending);
  assert.equal(h.browserCalls.length, 1);
  assert.equal(h.browserCalls[0]!.url, SITE_URL, "captured the URL from the infra map, not from the request");
  const refreshed = await h.kv.kv.getWithMetadata<{ capturedAt: string }>(key, "arrayBuffer");
  assert.equal(text(refreshed.value as ArrayBuffer), "jpeg-new");
});

test("a capture whose bytes did not change writes nothing to KV", async () => {
  const h = await harness(() => shot(bytes("jpeg-same")));
  await cacheShot(h, bytes("jpeg-same"), new Date(Date.now() - STALE_MS - 60_000).toISOString());
  const pending: Promise<unknown>[] = [];
  await request(h, "/connect/preview", pending);
  await Promise.all(pending);
  assert.equal(h.browserCalls.length, 1, "the frame was re-captured");
  assert.deepEqual(
    h.kv.puts.filter((key) => key.startsWith("shot:")),
    [],
    "an unchanged frame is not written again (KV writes are limited to 1,000 a day)",
  );
});

test("Browser Run 429 answers no_screenshot without a cache, and the cached frame with one", async () => {
  const missing = await harness(() => shot(null, 429));
  const cold = await request(missing);
  assert.equal(cold.status, 404);
  assert.deepEqual(await cold.json(), { error: "no_screenshot" });

  const cached = await harness(() => shot(null, 429));
  await cacheShot(cached, bytes("jpeg-old"), new Date(Date.now() - STALE_MS - 60_000).toISOString());
  const pending: Promise<unknown>[] = [];
  const response = await request(cached, "/connect/preview", pending);
  assert.equal(response.status, 200);
  assert.equal(text(await response.arrayBuffer()), "jpeg-old");
  await Promise.all(pending);
});

test("concurrent requests for one key capture once", async () => {
  const h = await harness(() => shot(bytes("jpeg-first")));
  const [first, second] = await Promise.all([request(h), request(h)]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(h.browserCalls.length, 1, "one capture per key at a time");
  assert.deepEqual([text(await first.arrayBuffer()), text(await second.arrayBuffer())], ["jpeg-first", "jpeg-first"]);
});

test("a runtime without the Browser Run binding answers no_screenshot", async () => {
  const h = await harness(() => shot(bytes("never")));
  const env = { ...h.env, BROWSER: undefined } as Env;
  const response = await worker.fetch(
    new Request(`${RUNTIME_URL}/connect/preview`, { headers: { authorization: `Bearer ${h.bearer}` } }),
    env,
  );
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "no_screenshot" });
  assert.equal(h.browserCalls.length, 0);
});

test("no selected Worker and a malformed preview slug answer without a capture", async () => {
  const h = await harness(() => shot(bytes("never")));
  const bad = await request(h, "/connect/preview?preview=../etc/passwd");
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: "invalid_input" });

  const none = await harness(() => shot(bytes("never")));
  await none.env.DB.prepare("DELETE FROM settings WHERE key = 'selected_script'").run();
  const response = await request(none);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "no_screenshot" });
  assert.equal(none.browserCalls.length, 0);
});

test("/connect/preview requires a bearer", async () => {
  const h = await harness(() => shot(bytes("never")));
  const response = await worker.fetch(new Request(`${RUNTIME_URL}/connect/preview`), h.env);
  assert.equal(response.status, 401);
  assert.equal(h.browserCalls.length, 0);
});

test("a script that is not the selected Worker answers 409 worker_changed without a capture", async () => {
  const h = await harness(() => shot(bytes("never")));
  await cacheShot(h, bytes("jpeg-shop"), new Date().toISOString());
  const stale = await request(h, "/connect/preview?script=other");
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: "worker_changed" });
  assert.equal(h.browserCalls.length, 0);

  const current = await request(h, "/connect/preview?script=shop");
  assert.equal(current.status, 200);
  assert.equal(text(await current.arrayBuffer()), "jpeg-shop");
});

test("a KV write that throws on a miss still serves the capture, never a 500", async () => {
  const h = await harness(() => shot(bytes("jpeg-fresh")));
  const put = h.env.CACHE.put.bind(h.env.CACHE);
  (h.env.CACHE as unknown as { put: unknown }).put = async (key: string, ...rest: unknown[]) => {
    if (key.startsWith("shot")) throw new Error("KV PUT failed: 429 Too Many Requests");
    return (put as (...args: unknown[]) => Promise<void>)(key, ...rest);
  };
  const response = await request(h);
  assert.equal(response.status, 200);
  assert.equal(text(await response.arrayBuffer()), "jpeg-fresh");
});

test("a failure resolving the capture URL answers no_screenshot, not 500", async () => {
  const h = await harness(() => shot(bytes("never")));
  // No cached infra document: resolving the URL needs a scan, and the scan's KV write throws.
  await h.env.CACHE.delete("infra:shop");
  (h.env.CACHE as unknown as { put: unknown }).put = async () => {
    throw new Error("KV PUT failed: 429 Too Many Requests");
  };
  globalThis.fetch = (async () => {
    throw new Error("network down");
  }) as typeof fetch;
  const response = await request(h);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "no_screenshot" });
});
