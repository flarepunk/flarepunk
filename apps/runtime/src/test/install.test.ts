import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../crypto.ts";
import type { Env } from "../env.ts";
import worker from "../index.ts";
import { createEmptyD1, createFakeKv } from "./fake-d1.ts";
import { MIGRATIONS } from "../migrations-data.ts";

const ORIGIN = "https://app.example.com";
const NONCE = "install-nonce-value";
const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";

type FetchCall = { url: string; method: string; body?: string };

function stubFetch(options: { userId?: string; secretStatus?: number } = {}) {
  const real = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.endsWith("/client/v4/user")) return Response.json({ result: { id: options.userId ?? "user-1" } });
    if (url.includes("/workers/scripts/flarepunk-runtime/secrets")) {
      return new Response(null, { status: options.secretStatus ?? 200 });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = real) };
}

async function setup() {
  const { db, sqlite } = createEmptyD1();
  const { kv, data } = createFakeKv();
  const env = {
    DB: db,
    CACHE: kv,
    INSTALLATION_ID: "installation-1",
    CF_ACCOUNT_ID: "account-1",
    OAUTH_CLIENT_ID: "client-1",
    DASHBOARD_ORIGINS: ORIGIN,
    INSTALL_CHALLENGE: await sha256(NONCE),
  } as Env;
  return { env, sqlite, kvData: data };
}

function installRequest(nonce = NONCE, body: Record<string, unknown> = {}): Request {
  return new Request(`${RUNTIME_URL}/install`, {
    method: "POST",
    headers: { authorization: `Bearer ${nonce}`, "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({
      refreshToken: "refresh-1",
      accessToken: "access-1",
      accessExpiresIn: 3600,
      cfUserId: "user-1",
      accountId: "account-1",
      scopes: "d1.read offline_access",
      ...body,
    }),
  });
}

function count(sqlite: ReturnType<typeof createEmptyD1>["sqlite"], table: string): number {
  return Number(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()!.count);
}

test("install happy path: generated secrets, marker, owner and sealed grant", async () => {
  const { env, sqlite, kvData } = await setup();
  const stub = stubFetch();
  try {
    const response = await worker.fetch(installRequest(), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
    assert.equal(response.headers.get("access-control-allow-credentials"), null);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.subject, "cf:user-1");
    assert.equal(body.migrations, MIGRATIONS.length);
    assert.equal(typeof body.token, "string");
    assert.ok(Date.parse(String(body.expiresAt)) > Date.now());

    const secretPuts = stub.calls.filter((call) => call.url.includes("/secrets"));
    assert.equal(secretPuts.length, 2);
    const names = secretPuts.map((call) => JSON.parse(call.body!).name).sort();
    assert.deepEqual(names, ["BOOTSTRAP_TOKEN", "FIELD_KEY"], "no SESSION_KEY: nothing reads it");
    const secrets = secretPuts.map((call) => JSON.parse(call.body!).text as string);
    for (const secret of secrets) {
      assert.equal(typeof secret, "string");
      assert.ok(!JSON.stringify(body).includes(secret), "generated secret never appears in the response");
    }
    assert.ok(!JSON.stringify(body).includes("refresh-1"), "install body is never echoed");
    assert.ok(!JSON.stringify(body).includes("access-1"), "install body is never echoed");

    const marker = sqlite.prepare("SELECT value FROM settings WHERE key = 'installation_id'").get()!;
    assert.equal(marker.value, "installation-1");
    const member = sqlite.prepare("SELECT subject, role FROM members").get()!;
    assert.deepEqual([member.subject, member.role], ["cf:user-1", "owner"]);
    const grant = sqlite.prepare("SELECT cf_user_id, account_id, refresh_token_enc, access_token_enc FROM grant").get()!;
    assert.equal(grant.cf_user_id, "user-1");
    assert.equal(grant.account_id, "account-1");
    assert.notEqual(grant.refresh_token_enc, "refresh-1");
    assert.match(String(grant.refresh_token_enc), /^f1\./);
    assert.match(String(grant.access_token_enc), /^f1\./);
    const kvMarker = JSON.parse(String(kvData.get("__flarepunk")!.value)) as { installationId: string; createdAt: string };
    assert.equal(kvMarker.installationId, "installation-1");
    assert.ok(Date.parse(kvMarker.createdAt) > 0);
  } finally {
    stub.restore();
  }
});

test("install is single use: a second call answers 410", async () => {
  const { env } = await setup();
  const stub = stubFetch();
  try {
    assert.equal((await worker.fetch(installRequest(), env)).status, 200);
    const second = await worker.fetch(installRequest(), env);
    assert.equal(second.status, 410);
    assert.deepEqual(await second.json(), { error: "already_installed" });
  } finally {
    stub.restore();
  }
});

test("install rejects a nonce that does not match the challenge", async () => {
  const { env, sqlite } = await setup();
  const stub = stubFetch();
  try {
    const response = await worker.fetch(installRequest("wrong-nonce"), env);
    assert.equal(response.status, 401);
    assert.equal(stub.calls.length, 0, "nothing reaches Cloudflare");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'").get()!.count, 0);
  } finally {
    stub.restore();
  }
});

test("install refuses a grant for a different Cloudflare user and writes nothing", async () => {
  const { env, sqlite, kvData } = await setup();
  const stub = stubFetch({ userId: "someone-else" });
  try {
    const response = await worker.fetch(installRequest(), env);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "not_owner" });
    assert.equal(stub.calls.filter((call) => call.url.includes("/secrets")).length, 0);
    assert.equal(count(sqlite, "members"), 0);
    assert.equal(count(sqlite, "grant"), 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM settings WHERE key = 'installation_id'").get()!.count, 0);
    assert.equal(kvData.size, 0);
  } finally {
    stub.restore();
  }
});

test("a failed secret write leaves the runtime un-installed so install can be retried", async () => {
  const { env, sqlite, kvData } = await setup();
  const stub = stubFetch({ secretStatus: 500 });
  try {
    const response = await worker.fetch(installRequest(), env);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "secret_write_failed" });
    assert.equal(count(sqlite, "members"), 0);
    assert.equal(count(sqlite, "grant"), 0);
    assert.equal(kvData.size, 0);
  } finally {
    stub.restore();
  }
});

test("install without a configured challenge answers 503", async () => {
  const { env } = await setup();
  const response = await worker.fetch(installRequest(), { ...env, INSTALL_CHALLENGE: undefined });
  assert.equal(response.status, 503);
});
