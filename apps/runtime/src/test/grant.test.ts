import assert from "node:assert/strict";
import { test } from "node:test";
import { base64url } from "../crypto.ts";
import type { Env } from "../env.ts";
import { cloudflareAccessToken, sealGrantTokens } from "../grant.ts";
import { GRANT_ACCESS_TOKEN, GRANT_REFRESH_TOKEN, openField } from "../seal.ts";
import { createFakeKv, createRuntimeD1 } from "./fake-d1.ts";

const FIELD_KEY = base64url(new Uint8Array(32).fill(9));
const NOW = new Date().toISOString();

type TokenStubOptions = {
  status?: number;
  error?: string;
  accessToken?: string;
  refreshToken?: string;
  delay?: number;
};

function stubTokenEndpoint(options: TokenStubOptions = {}) {
  const real = globalThis.fetch;
  const calls: { url: string; body: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: String(init?.body ?? "") });
    if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
    if (options.status && options.status >= 400) {
      return Response.json({ error: options.error ?? "server_error" }, { status: options.status });
    }
    return Response.json({
      access_token: options.accessToken ?? "access-new",
      refresh_token: options.refreshToken ?? "refresh-new",
      expires_in: 3600,
    });
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = real) };
}

async function setup(tokens: { refreshToken?: string; accessToken?: string; accessExpiresAt?: string } = {}) {
  const { db, sqlite } = createRuntimeD1();
  const accessExpiresAt = tokens.accessExpiresAt ?? new Date(Date.now() - 60_000).toISOString();
  const sealed = await sealGrantTokens(FIELD_KEY, {
    refreshToken: tokens.refreshToken ?? "refresh-old",
    accessToken: tokens.accessToken ?? "access-old",
    accessExpiresAt,
  });
  sqlite
    .prepare(
      "INSERT INTO grant (id, cf_user_id, account_id, scopes, refresh_token_enc, access_token_enc, access_expires_at, updated_at) VALUES (1, 'user-1', 'account-1', 'd1.read', ?, ?, ?, ?)",
    )
    .run(sealed.refreshTokenEnc, sealed.accessTokenEnc, accessExpiresAt, NOW);
  const env = { DB: db, CACHE: createFakeKv().kv, OAUTH_CLIENT_ID: "client-1", FIELD_KEY } as Env;
  return { env, sqlite };
}

function grantRow(sqlite: ReturnType<typeof createRuntimeD1>["sqlite"]) {
  return sqlite
    .prepare("SELECT refresh_token_enc, access_token_enc, access_expires_at FROM grant WHERE id = 1")
    .get()! as { refresh_token_enc: string; access_token_enc: string; access_expires_at: string };
}

test("reuses the cached access token until 60 s before expiry", async () => {
  const { env } = await setup({ accessToken: "access-cached", accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  const stub = stubTokenEndpoint();
  try {
    assert.equal(await cloudflareAccessToken(env), "access-cached");
    assert.equal(stub.calls.length, 0, "no token request while the cached token is fresh");
  } finally {
    stub.restore();
  }
});

test("refreshes as a public client and persists the rotated token before returning it", async () => {
  const { env, sqlite } = await setup();
  const stub = stubTokenEndpoint();
  try {
    const token = await cloudflareAccessToken(env);
    assert.equal(token, "access-new");
    assert.equal(stub.calls.length, 1);

    const body = new URLSearchParams(stub.calls[0]!.body);
    assert.equal(body.get("grant_type"), "refresh_token");
    assert.equal(body.get("refresh_token"), "refresh-old");
    assert.equal(body.get("client_id"), "client-1");
    assert.equal(body.get("client_secret"), null, "public client never sends a secret");

    // Persist-before-use: the promise only resolves after the rotated refresh token is durable.
    const row = grantRow(sqlite);
    assert.equal(await openField(FIELD_KEY, GRANT_REFRESH_TOKEN, row.refresh_token_enc), "refresh-new");
    assert.equal(await openField(FIELD_KEY, GRANT_ACCESS_TOKEN, row.access_token_enc), "access-new");
    assert.ok(Date.parse(row.access_expires_at) > Date.now());
  } finally {
    stub.restore();
  }
});

test("concurrent callers make exactly one token request", async () => {
  const { env, sqlite } = await setup();
  const stub = stubTokenEndpoint({ delay: 20 });
  try {
    const [first, second] = await Promise.all([cloudflareAccessToken(env), cloudflareAccessToken(env)]);
    assert.equal(first, "access-new");
    assert.equal(second, "access-new");
    assert.equal(stub.calls.length, 1, "the lease holder is the only caller that refreshes");
    assert.equal(await openField(FIELD_KEY, GRANT_REFRESH_TOKEN, grantRow(sqlite).refresh_token_enc), "refresh-new");
  } finally {
    stub.restore();
  }
});

test("invalid_grant sets reconnect_required and is never retried", async () => {
  const { env, sqlite } = await setup();
  const stub = stubTokenEndpoint({ status: 400, error: "invalid_grant" });
  try {
    await assert.rejects(cloudflareAccessToken(env), /reconnect_required/);
    const flag = sqlite.prepare("SELECT value FROM settings WHERE key = 'reconnect_required'").get()!;
    assert.equal(flag.value, "1");
    await assert.rejects(cloudflareAccessToken(env), /reconnect_required/);
    assert.equal(stub.calls.length, 1, "the second call makes no token request");
  } finally {
    stub.restore();
  }
});

test("force refreshes even with a fresh cached token (daily cron path)", async () => {
  const { env } = await setup({ accessToken: "access-cached", accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  const stub = stubTokenEndpoint();
  try {
    assert.equal(await cloudflareAccessToken(env, { force: true }), "access-new");
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});

test("a missing grant reports reconnect_required without a token request", async () => {
  const { db } = createRuntimeD1();
  const env = { DB: db, CACHE: createFakeKv().kv, OAUTH_CLIENT_ID: "client-1", FIELD_KEY } as Env;
  await db.prepare("DELETE FROM grant").run();
  const stub = stubTokenEndpoint();
  try {
    await assert.rejects(cloudflareAccessToken(env), /reconnect_required/);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});
