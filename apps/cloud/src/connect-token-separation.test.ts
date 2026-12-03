// Regression for Task 0.1: the MCP client and the dashboard client each keep their own Cloudflare refresh token.
// Real SQL (node:sqlite with every cloud migration) and a fake Cloudflare that behaves like the real one: refresh tokens are
// tagged by the client that minted them, rotate on every refresh, and answer 400 invalid_grant when presented by the other client.
//
// "Old code would fail at step N" (checked by hand against the pre-fix code, not a test):
//   step 3 fails: the dashboard callback's upsert overwrote cf_connections with D1 and token_client = 'dashboard'.
//   step 4 fails: cfTokenFor refreshes D1 with the MCP client, Cloudflare answers invalid_grant, so ok is false ("Reconnect required").
//   Had step 4 passed, the MCP rotation would have written M2 into connections.refresh_token, and step 5's dashboard refresh of M2
//   with the dashboard client would answer invalid_grant and delete the session.
import { handleConnect, openGrant } from "./connect.ts";
import { openForSession, SEAL_REFRESH_TOKEN } from "./session-crypto.ts";
import type { Env } from "./env.ts";
import { cfGet } from "./cf.ts";
import { cfTokenFor, resetCfTokenCache } from "./mcp/cf-token.ts";
import { decryptToken } from "./mcp/crypto.ts";
import { createFakeD1 } from "./mcp/fake-d1.ts";
import { handleOAuth, type OAuthDeps } from "./mcp/oauth.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function toB64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const MCP_ORIGIN = "https://mcp.example.com";
const REDIRECT = "http://localhost:9999/cb";
const CLIENT_TAG: Record<string, string> = { "mcp-id": "M", "dash-id": "D" };

/** Fake Cloudflare: oauth2/token plus the REST reads the two sign-in flows make. */
function fakeCloudflare() {
  const live = new Map<string, string>(); // current refresh token -> client_id
  const counters: Record<string, number> = { M: 0, D: 0 };
  const log: { clientId: string; grant: string; sent: string }[] = [];
  const mint = (clientId: string) => {
    const tag = CLIENT_TAG[clientId]!;
    const token = `${tag}${++counters[tag]!}`;
    live.set(token, clientId);
    return token;
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://dash.cloudflare.com/oauth2/token") {
      const body = init!.body as URLSearchParams;
      const clientId = body.get("client_id") ?? "";
      const grant = body.get("grant_type") ?? "";
      if (!CLIENT_TAG[clientId]) return Response.json({ error: "invalid_client" }, { status: 401 });
      if (grant === "authorization_code") {
        log.push({ clientId, grant, sent: body.get("code") ?? "" });
        return Response.json({ access_token: `access-${clientId}`, refresh_token: mint(clientId), expires_in: 3600, scope: `scope-${clientId}` });
      }
      const sent = body.get("refresh_token") ?? "";
      log.push({ clientId, grant, sent });
      if (live.get(sent) !== clientId) return Response.json({ error: "invalid_grant" }, { status: 400 });
      live.delete(sent);
      return Response.json({ access_token: `access-${clientId}`, refresh_token: mint(clientId), expires_in: 3600 });
    }
    const path = url.replace("https://api.cloudflare.com/client/v4", "");
    if (path === "/user") return Response.json({ result: { id: "cf-user", email: "ada@example.com", first_name: "Ada", last_name: "L" } });
    if (path === "/accounts") return Response.json({ result: [{ id: "cfa-a", name: "Alpha" }] });
    if (path.startsWith("/accounts/cfa-a/workers/scripts")) return Response.json({ result: [{ id: "w" }] });
    if (path.startsWith("/zones")) return Response.json({ result: [{ name: "example.com" }] });
    throw new Error(`unexpected Cloudflare request ${url}`);
  }) as typeof fetch;
  return { fetchImpl, log, live };
}

async function run(): Promise<void> {
  const real = globalThis.fetch;
  const cloudflare = fakeCloudflare();
  globalThis.fetch = cloudflare.fetchImpl;
  try {
    const { db, sqlite } = createFakeD1();
    const env = {
      DB: db,
      TOKEN_ENCRYPTION_KEY: KEY,
      OAUTH_CLIENT_ID: "dash-id",
      OAUTH_CLIENT_SECRET: "dash-secret",
      OAUTH_REDIRECT_URI: "http://localhost:5173/cloud/v1/connect/callback",
      DASHBOARD_ORIGIN: "http://localhost:5173",
      MCP_OAUTH_CLIENT_ID: "mcp-id",
      MCP_OAUTH_CLIENT_SECRET: "mcp-secret",
      MCP_OAUTH_REDIRECT_URI: `${MCP_ORIGIN}/oauth/callback`,
    } as Env;
    const deps: OAuthDeps = { fetch: (input, init) => globalThis.fetch(input, init), cfFetch: cfGet };
    const cfRow = () =>
      sqlite.prepare("SELECT id, refresh_token_enc, token_client, scopes, updated_at FROM cf_connections").get() as {
        id: string; refresh_token_enc: string; token_client: string; scopes: string; updated_at: string;
      };
    const stored = async () => decryptToken(KEY, cfRow().refresh_token_enc);
    let cookieValue = "";
    const rawSession = () => sqlite.prepare("SELECT refresh_token, cf_connection_id FROM connections").get() as { refresh_token: string; cf_connection_id: string | null };
    // The stored token is sealed with the session cookie; open it the way connect.ts does.
    const session = async () => {
      const raw = rawSession();
      assert(raw.refresh_token.startsWith("s1."), "session token is sealed at rest");
      return { refresh_token: await openForSession(cookieValue, SEAL_REFRESH_TOKEN, raw.refresh_token), cf_connection_id: raw.cf_connection_id };
    };

    // 1. MCP sign-in through oauth.ts finish.
    const oauth = (method: string, path: string, init: { json?: unknown } = {}) =>
      handleOAuth(
        new Request(`${MCP_ORIGIN}${path}`, { method, headers: init.json ? { "content-type": "application/json" } : {}, body: init.json ? JSON.stringify(init.json) : undefined }),
        env,
        deps,
      ) as Promise<Response>;
    const registered = (await (await oauth("POST", "/oauth/register", { json: { client_name: "Cursor", redirect_uris: [REDIRECT] } })).json()) as { client_id: string };
    const verifier = toB64Url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = toB64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    const authorized = await oauth(
      "GET",
      `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: registered.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "s" })}`,
    );
    const cfState = new URL(authorized.headers.get("location")!).searchParams.get("state")!;
    const finished = await oauth("GET", `/oauth/callback?code=cf-code&state=${cfState}`);
    assertEqual(finished.status, 302, "step 1: mcp callback redirects");
    assertEqual([await stored(), cfRow().token_client], ["M1", "mcp"], "step 1: MCP token stored");
    const afterMcp = cfRow();

    // 2. Dashboard sign-in through connect.ts callback (same Cloudflare user and account, so the same cf_connections row).
    const login = await handleConnect(new Request("https://cloud.example.com/cloud/v1/connect/login"), "/cloud/v1/connect/login", env, {});
    const cookie = /fp_connect=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")![1]!;
    cookieValue = cookie;
    const dashState = new URL(login.headers.get("location")!).searchParams.get("state")!;
    const callbackUrl = `https://cloud.example.com/cloud/v1/connect/callback?${new URLSearchParams({ code: "dash-code", state: dashState })}`;
    const done = await handleConnect(new Request(callbackUrl, { headers: { cookie: `fp_connect=${cookie}` } }), "/cloud/v1/connect/callback", env, {});
    assertEqual(done.status, 302, "step 2: dashboard callback redirects");
    assertEqual(done.headers.get("location")!.includes("error="), false, "step 2: no error");
    const status = (await (
      await handleConnect(new Request("https://cloud.example.com/cloud/v1/connect/status", { headers: { cookie: `fp_connect=${cookie}` } }), "/cloud/v1/connect/status", env, {})
    ).json()) as { accountId: string; accountName: string | null; zoneName: string | null };
    assertEqual([status.accountId, status.accountName, status.zoneName], ["cfa-a", "Alpha", "example.com"], "step 2: status names the account, not the zone");
    // Sessions from before migration 0023 have no account_name and fall back to the linked cf_connection.
    sqlite.exec("UPDATE connections SET account_name = NULL");
    const legacy = (await (
      await handleConnect(new Request("https://cloud.example.com/cloud/v1/connect/status", { headers: { cookie: `fp_connect=${cookie}` } }), "/cloud/v1/connect/status", env, {})
    ).json()) as { accountName: string | null };
    assertEqual(legacy.accountName, "Alpha", "step 2: legacy session falls back to cf_account_name");

    // 3. cf_connections is untouched; the session has its own token and the link.
    const afterDash = cfRow();
    assertEqual([await stored(), afterDash.token_client, afterDash.scopes, afterDash.updated_at], ["M1", "mcp", afterMcp.scopes, afterMcp.updated_at], "step 3: MCP row unchanged");
    assertEqual(await session(), { refresh_token: "D1", cf_connection_id: afterDash.id }, "step 3: session holds D1 and is linked");

    // 4. An agent call for a Project on that Connection.
    const owner = (sqlite.prepare("SELECT owner_account_id AS o FROM cf_connections").get() as { o: string }).o;
    const org = (sqlite.prepare("SELECT id FROM organizations").get() as { id: string }).id;
    sqlite
      .prepare("INSERT INTO projects (id, org_id, connection_id, name, mode, created_by_account_id, created_at, updated_at) VALUES ('p', ?, ?, 'proj', 'production', ?, 't', 't')")
      .run(org, afterDash.id, owner);
    const identity = { accountId: owner, orgId: org, connectionId: "tok", clientId: "c" };
    resetCfTokenCache();
    const first = await cfTokenFor(env, identity, { connection_id: afterDash.id });
    assertEqual(first.ok, true, "step 4: cfTokenFor ok");
    assertEqual(cloudflare.log.filter((entry) => entry.grant === "refresh_token").map((entry) => [entry.clientId, entry.sent]), [["mcp-id", "M1"]], "step 4: MCP-client refresh of M1");
    assertEqual([await stored(), (await session()).refresh_token], ["M2", "D1"], "step 4: row holds M2, session still D1");

    // 5. A dashboard call through openGrant.
    const grant = await openGrant(new Request("https://cloud.example.com/cloud/v1/connect/workers", { headers: { cookie: `fp_connect=${cookie}` } }), env);
    assertEqual(grant instanceof Response, false, "step 5: openGrant succeeds");
    assertEqual(cloudflare.log.filter((entry) => entry.grant === "refresh_token").map((entry) => [entry.clientId, entry.sent]), [["mcp-id", "M1"], ["dash-id", "D1"]], "step 5: dashboard-client refresh of D1");
    assertEqual([await stored(), (await session()).refresh_token], ["M2", "D2"], "step 5: row still M2, session D2");

    // 6. cfTokenFor again after the cache is reset.
    resetCfTokenCache();
    assertEqual((await cfTokenFor(env, identity, { connection_id: afterDash.id })).ok, true, "step 6: cfTokenFor ok again");
    assertEqual([await stored(), (await session()).refresh_token], ["M3", "D2"], "step 6: tokens rotate independently");
  } finally {
    globalThis.fetch = real;
  }
}

await run();
console.log("ok - MCP and dashboard tokens stay separate across sign-in, refresh and rotation");
console.log("connect token separation tests passed");
