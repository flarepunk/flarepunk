import assert from "node:assert/strict";
import { test } from "node:test";
import { base64url, sha256 } from "../crypto.ts";
import type { Env } from "../env.ts";
import { sealGrantTokens } from "../grant.ts";
import worker from "../index.ts";
import { GRANT_REFRESH_TOKEN, openField } from "../seal.ts";
import { createFakeKv, createRuntimeD1 } from "./fake-d1.ts";

const FIELD_KEY = base64url(new Uint8Array(32).fill(5));
const ORIGIN = "https://app.example.com";
const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";
const NOW = new Date().toISOString();

function stubCloudflare(options: { userId?: string; refreshToken?: string } = {}) {
  const real = globalThis.fetch;
  const calls: { url: string; body: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: String(init?.body ?? "") });
    if (url.endsWith("/client/v4/user")) return Response.json({ result: { id: options.userId ?? "user-1" } });
    if (url === "https://dash.cloudflare.com/oauth2/token") {
      return Response.json({
        access_token: "access-new",
        refresh_token: options.refreshToken ?? "refresh-new",
        expires_in: 3600,
        scope: "d1.read offline_access",
      });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = real) };
}

async function setup() {
  const { db, sqlite } = createRuntimeD1();
  const sealed = await sealGrantTokens(FIELD_KEY, {
    refreshToken: "refresh-old",
    accessToken: "access-old",
    accessExpiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  sqlite
    .prepare(
      "INSERT INTO grant (id, cf_user_id, account_id, scopes, refresh_token_enc, access_token_enc, access_expires_at, updated_at) VALUES (1, 'user-1', 'account-1', 'd1.read', ?, ?, ?, ?)",
    )
    .run(sealed.refreshTokenEnc, sealed.accessTokenEnc, new Date(Date.now() - 60_000).toISOString(), NOW);
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES ('cf:user-1', 'owner', ?)").run(NOW);
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('reconnect_required', '1')").run();
  const env = { DB: db, CACHE: createFakeKv().kv, OAUTH_CLIENT_ID: "client-1", FIELD_KEY, DASHBOARD_ORIGINS: ORIGIN } as Env;
  return { env, sqlite };
}

function exchangeRequest(): Request {
  return new Request(`${RUNTIME_URL}/auth/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ code: "code-1", codeVerifier: "verifier-1", redirectUri: `${ORIGIN}/callback` }),
  });
}

function refreshTokenEnc(sqlite: ReturnType<typeof createRuntimeD1>["sqlite"]): string {
  return String(sqlite.prepare("SELECT refresh_token_enc FROM grant WHERE id = 1").get()!.refresh_token_enc);
}

test("exchange persists the rotated refresh token, clears reconnect_required and returns a runtime bearer", async () => {
  const { env, sqlite } = await setup();
  const stub = stubCloudflare();
  try {
    const response = await worker.fetch(exchangeRequest(), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.subject, "cf:user-1");
    assert.equal(typeof body.token, "string");
    assert.ok(Date.parse(String(body.expiresAt)) > Date.now());
    assert.ok(!JSON.stringify(body).includes("access-new"), "Cloudflare token never reaches the browser");

    const tokenCall = stub.calls.find((call) => call.url === "https://dash.cloudflare.com/oauth2/token")!;
    const params = new URLSearchParams(tokenCall.body);
    assert.equal(params.get("grant_type"), "authorization_code");
    assert.equal(params.get("code"), "code-1");
    assert.equal(params.get("code_verifier"), "verifier-1");
    assert.equal(params.get("redirect_uri"), `${ORIGIN}/callback`);
    assert.equal(params.get("client_id"), "client-1");
    assert.equal(params.get("client_secret"), null, "public client never sends a secret");

    assert.equal(await openField(FIELD_KEY, GRANT_REFRESH_TOKEN, refreshTokenEnc(sqlite)), "refresh-new");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM settings WHERE key = 'reconnect_required'").get()!.count, 0);
  } finally {
    stub.restore();
  }
});

test("exchange refuses a Cloudflare user who is not the owner and keeps the grant", async () => {
  const { env, sqlite } = await setup();
  const stub = stubCloudflare({ userId: "someone-else" });
  try {
    const response = await worker.fetch(exchangeRequest(), env);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "not_owner" });
    assert.equal(await openField(FIELD_KEY, GRANT_REFRESH_TOKEN, refreshTokenEnc(sqlite)), "refresh-old");
  } finally {
    stub.restore();
  }
});

test("renew revokes the old runtime bearer and issues a new one", async () => {
  const { env, sqlite } = await setup();
  const old = "runtime-bearer-old";
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, 'cf:user-1', ?, ?)")
    .run(await sha256(old), new Date(Date.now() + 3_600_000).toISOString(), NOW);

  const response = await worker.fetch(
    new Request(`${RUNTIME_URL}/auth/renew`, {
      method: "POST",
      headers: { authorization: `Bearer ${old}`, origin: ORIGIN },
    }),
    env,
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { token: string; expiresAt: string };
  assert.notEqual(body.token, old);
  assert.ok(Date.parse(body.expiresAt) > Date.now());
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM access_tokens WHERE token_hash = ?").get(await sha256(old))!.count,
    0,
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM access_tokens WHERE token_hash = ?").get(await sha256(body.token))!.count,
    1,
  );
});

test("renew rejects an unknown bearer", async () => {
  const { env } = await setup();
  const response = await worker.fetch(
    new Request(`${RUNTIME_URL}/auth/renew`, { method: "POST", headers: { authorization: "Bearer nope" } }),
    env,
  );
  assert.equal(response.status, 401);
});
