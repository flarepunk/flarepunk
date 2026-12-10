// `/connect/icon`: the site icon is read from the site once and cached in KV for a day per Worker, so the dashboard's
// cards do not re-fetch a page and an image every time they render.
import assert from "node:assert/strict";
import { test } from "node:test";
import { base64url, randomToken, sha256, sha256Bytes } from "../../crypto.ts";
import type { Env } from "../../env.ts";
import worker from "../../index.ts";
import { writeInfraDocument } from "../../connect/infra-cache.ts";
import { sealGrantTokens } from "../../grant.ts";
import { createFakeKv, createRuntimeD1, type FakeKv } from "../fake-d1.ts";

const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";
const ORIGIN = "https://app.example.com";
const FIELD_KEY = base64url(new Uint8Array(32).fill(11));
const SITE = "https://shop.example.com/";
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

type Harness = { env: Env; kv: FakeKv; bearer: string };

async function harness(): Promise<Harness> {
  const { db, sqlite } = createRuntimeD1();
  const now = new Date();
  const sealed = await sealGrantTokens(FIELD_KEY, {
    refreshToken: "refresh-1",
    accessToken: "access-1",
    accessExpiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
  });
  sqlite
    .prepare(
      "INSERT INTO grant (id, cf_user_id, account_id, scopes, refresh_token_enc, access_token_enc, access_expires_at, updated_at) VALUES (1, 'user-1', 'account-1', 'd1.read', ?, ?, ?, ?)",
    )
    .run(sealed.refreshTokenEnc, sealed.accessTokenEnc, new Date(now.getTime() + 3_600_000).toISOString(), now.toISOString());
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES ('cf:user-1', 'owner', ?)").run(now.toISOString());
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('installation_id', 'installation-1')").run();
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('selected_script', 'shop')").run();
  const bearer = randomToken();
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, 'cf:user-1', ?, ?)")
    .run(await sha256(bearer), new Date(now.getTime() + 3_600_000).toISOString(), now.toISOString());

  const kv = createFakeKv();
  const env = {
    DB: db,
    CACHE: kv.kv,
    FIELD_KEY,
    INSTALLATION_ID: "installation-1",
    DASHBOARD_ORIGINS: ORIGIN,
  } as Env;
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
  return { env, kv, bearer };
}

function iconRequest(h: Harness, query = ""): Promise<Response> {
  return worker.fetch(
    new Request(`${RUNTIME_URL}/connect/icon${query}`, { headers: { authorization: `Bearer ${h.bearer}` } }),
    h.env,
  );
}

test("a cached icon is served without reading the site again", async () => {
  const h = await harness();
  await h.kv.kv.put(`icon:${await sha256("shop")}`, PNG.buffer, {
    expirationTtl: 86_400,
    metadata: { capturedAt: new Date().toISOString(), sha256: await sha256Bytes(PNG), href: SITE, type: "image/png" },
  });
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("the site must not be read when the icon is cached");
  }) as typeof fetch;
  try {
    const response = await iconRequest(h);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), PNG);
  } finally {
    globalThis.fetch = real;
  }
});

test("a missing icon is read from the site once and cached in KV", async () => {
  const h = await harness();
  const real = globalThis.fetch;
  const calls: string[] = [];
  // A real fetch reports the final URL on the response, and the icon reader refuses a redirect that leaves the site.
  const at = (url: string, body: BodyInit, init: ResponseInit): Response =>
    Object.defineProperty(new Response(body, init), "url", { value: url }) as Response;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url === SITE) {
      return at(
        SITE,
        '<html><head><link rel="icon" href="/favicon.png" sizes="64x64"></head></html>',
        { headers: { "content-type": "text/html" } },
      );
    }
    if (url === `${SITE}favicon.png`) return at(url, PNG, { headers: { "content-type": "image/png" } });
    return at(url, "not found", { status: 404 });
  }) as typeof fetch;
  try {
    const first = await iconRequest(h);
    assert.equal(first.status, 200);
    assert.deepEqual(new Uint8Array(await first.arrayBuffer()), PNG);
    const stored = await h.kv.kv.getWithMetadata<{ type: string }>(`icon:${await sha256("shop")}`, "arrayBuffer");
    assert.deepEqual(new Uint8Array(stored.value as ArrayBuffer), PNG);
    assert.equal(stored.metadata?.type, "image/png");

    calls.length = 0;
    const second = await iconRequest(h);
    assert.equal(second.status, 200);
    assert.deepEqual(calls, [], "the second read comes from KV");
  } finally {
    globalThis.fetch = real;
  }
});
