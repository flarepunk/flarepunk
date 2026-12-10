// The runtime's OAuth server: registration restricted to loopback plus an exact allowlist, the identity step that hands
// a browser to the dashboard's consent screen, and the consent step the dashboard approves with its bearer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pkceS256, randomToken, sha256 } from "../crypto.ts";
import type { Env } from "../env.ts";
import worker from "../index.ts";
import { createFakeKv, createRuntimeD1, type FakeD1 } from "./fake-d1.ts";

const ORIGIN = "https://app.example.com";
const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";
const CLIENT_ID = "client-1";
const REDIRECT = "http://localhost:5173/callback";
const VERIFIER = "verifier-1";

async function setup(options: { allowedRedirects?: string } = {}): Promise<{ env: Env; sqlite: FakeD1["sqlite"]; bearer: string }> {
  const { db, sqlite } = createRuntimeD1();
  const now = new Date().toISOString();
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES ('cf:user-1', 'owner', ?)").run(now);
  const bearer = randomToken();
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, 'cf:user-1', ?, ?)")
    .run(await sha256(bearer), new Date(Date.now() + 3_600_000).toISOString(), now);
  const env = {
    DB: db,
    CACHE: createFakeKv().kv,
    DASHBOARD_ORIGINS: ORIGIN,
    OAUTH_ALLOWED_REDIRECTS: options.allowedRedirects,
  } as Env;
  return { env, sqlite, bearer };
}

function seedClient(sqlite: FakeD1["sqlite"], id = CLIENT_ID, redirects = [REDIRECT]): void {
  sqlite
    .prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, 'Claude Code', ?, ?)")
    .run(id, JSON.stringify(redirects), new Date().toISOString());
}

function register(body: unknown): Request {
  return new Request(`${RUNTIME_URL}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
    body: JSON.stringify(body),
  });
}

async function challenge(): Promise<string> {
  return pkceS256(VERIFIER);
}

async function authorizeQuery(): Promise<string> {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    code_challenge: await challenge(),
    code_challenge_method: "S256",
    state: "state-1",
    scope: "read",
  });
  return params.toString();
}

async function approveBody(): Promise<string> {
  return JSON.stringify({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    code_challenge: await challenge(),
    code_challenge_method: "S256",
    state: "state-1",
  });
}

function consentTarget(html: string): URL {
  const match = /content="0;url=([^"]+)"/.exec(html);
  assert.ok(match, "the page sends the browser on with a meta refresh");
  return new URL(match[1]!.replaceAll("&amp;", "&"));
}

test("registration accepts loopback redirects on localhost, 127.0.0.1 and [::1]", async () => {
  const { env } = await setup();
  const response = await worker.fetch(
    register({
      client_name: "Claude Code",
      redirect_uris: ["http://localhost:5173/callback", "http://127.0.0.1:8787/cb", "http://[::1]:3000/cb"],
    }),
    env,
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { client_id: string; token_endpoint_auth_method: string };
  assert.equal(typeof body.client_id, "string");
  assert.equal(body.token_endpoint_auth_method, "none", "a public client never gets a secret");
});

test("registration refuses an arbitrary https redirect and a loopback URI without a port", async () => {
  const { env } = await setup();
  for (const redirect of ["https://evil.example.net/callback", "http://localhost/callback", "https://localhost:5173/cb"]) {
    const response = await worker.fetch(register({ client_name: "x", redirect_uris: [redirect] }), env);
    assert.equal(response.status, 400, redirect);
    assert.deepEqual(await response.json(), { error: "invalid_client_metadata" }, redirect);
  }
});

test("registration accepts only the exact redirects in OAUTH_ALLOWED_REDIRECTS", async () => {
  const allowed = "https://claude.ai/api/mcp/auth_callback";
  const { env } = await setup({ allowedRedirects: `${allowed}, https://other.example.com/cb` });
  const accepted = await worker.fetch(register({ client_name: "Claude", redirect_uris: [allowed] }), env);
  assert.equal(accepted.status, 200);
  const rejected = await worker.fetch(register({ client_name: "Claude", redirect_uris: [`${allowed}/extra`] }), env);
  assert.equal(rejected.status, 400, "the allowlist is exact, not a prefix");
});

test("registration stops at 50 clients", async () => {
  const { env, sqlite } = await setup();
  for (let index = 0; index < 50; index += 1) seedClient(sqlite, `client-${index}`);
  const response = await worker.fetch(register({ client_name: "one too many", redirect_uris: [REDIRECT] }), env);
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: "too_many_clients" });
});

test("/oauth/authorize without a bearer hands the browser to the dashboard consent screen", async () => {
  const { env, sqlite } = await setup();
  seedClient(sqlite);
  const response = await worker.fetch(new Request(`${RUNTIME_URL}/oauth/authorize?${await authorizeQuery()}`), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const target = consentTarget(await response.text());
  assert.equal(target.origin, ORIGIN, "the first DASHBOARD_ORIGINS entry, not a hardcoded host");
  assert.equal(target.pathname, "/oauth/consent");
  assert.deepEqual(Object.fromEntries(target.searchParams), {
    client_id: CLIENT_ID,
    client_name: "Claude Code",
    redirect_uri: REDIRECT,
    redirect_host: "localhost:5173",
    code_challenge: await challenge(),
    code_challenge_method: "S256",
    response_type: "code",
    state: "state-1",
    scope: "read",
    // The dashboard approves on the runtime it has stored, not on whichever backend sent the browser here.
    runtime: RUNTIME_URL,
  });
});

test("/oauth/authorize refuses an unknown client and a redirect the client never registered", async () => {
  const { env, sqlite } = await setup();
  seedClient(sqlite);
  const unknown = await worker.fetch(
    new Request(`${RUNTIME_URL}/oauth/authorize?${(await authorizeQuery()).replace(CLIENT_ID, "nobody")}`),
    env,
  );
  assert.equal(unknown.status, 400);
  assert.deepEqual(await unknown.json(), { error: "invalid_client" });

  const mismatch = await worker.fetch(
    new Request(`${RUNTIME_URL}/oauth/authorize?${(await authorizeQuery()).replace("5173", "5174")}`),
    env,
  );
  assert.equal(mismatch.status, 400);
  assert.deepEqual(await mismatch.json(), { error: "invalid_client" });
});

test("/oauth/authorize with a bearer issues the code directly, for non-browser callers", async () => {
  const { env, sqlite, bearer } = await setup();
  seedClient(sqlite);
  const response = await worker.fetch(
    new Request(`${RUNTIME_URL}/oauth/authorize?${await authorizeQuery()}`, { headers: { authorization: `Bearer ${bearer}` } }),
    env,
  );
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get("location") ?? "");
  assert.equal(`${location.origin}${location.pathname}`, REDIRECT);
  assert.equal(location.searchParams.get("state"), "state-1");
  assert.ok(location.searchParams.get("code"));
});

test("/oauth/authorize/approve needs a bearer", async () => {
  const { env, sqlite } = await setup();
  seedClient(sqlite);
  const response = await worker.fetch(
    new Request(`${RUNTIME_URL}/oauth/authorize/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: await approveBody(),
    }),
    env,
  );
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "unauthorized" });
  assert.equal(Number(sqlite.prepare("SELECT COUNT(*) AS count FROM oauth_codes").get()!.count), 0, "no code was created");
});

test("the dashboard's approval returns the client redirect and binds the code to the PKCE challenge", async () => {
  const { env, sqlite, bearer } = await setup();
  seedClient(sqlite);
  const approved = await worker.fetch(
    new Request(`${RUNTIME_URL}/oauth/authorize/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: await approveBody(),
    }),
    env,
  );
  assert.equal(approved.status, 200);
  const { redirect } = (await approved.json()) as { redirect: string };
  const target = new URL(redirect);
  assert.equal(`${target.origin}${target.pathname}`, REDIRECT);
  assert.equal(target.searchParams.get("state"), "state-1");
  const code = target.searchParams.get("code") ?? "";
  assert.ok(code, "the code travels on the client's redirect URI");

  const row = sqlite.prepare("SELECT client_id, subject, code_challenge, redirect_uri FROM oauth_codes").get() as {
    client_id: string;
    subject: string;
    code_challenge: string;
    redirect_uri: string;
  };
  assert.deepEqual(
    [row.client_id, row.subject, row.code_challenge, row.redirect_uri],
    [CLIENT_ID, "cf:user-1", await challenge(), REDIRECT],
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM oauth_codes WHERE code_hash = ?").get(await sha256(code))!.count,
    1,
    "only the sha256 of the code is stored",
  );

  const wrong = await exchangeCode(env, code, "not-the-verifier");
  assert.equal(wrong.status, 400, "the code is bound to the challenge, not to whatever verifier arrives");
  const right = await exchangeCode(env, code, VERIFIER);
  assert.equal(right.status, 200);
  assert.equal(typeof ((await right.json()) as { access_token: string }).access_token, "string");
});

function exchangeCode(env: Env, code: string, verifier: string): Promise<Response> {
  return worker.fetch(
    new Request(`${RUNTIME_URL}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT,
        client_id: CLIENT_ID,
      }).toString(),
    }),
    env,
  );
}
