import { isCloudRoute } from "../allowlist.ts";
import type { Env } from "../env.ts";
import { createFakeD1, type SqliteDb } from "./fake-d1.ts";
import { decryptToken } from "./crypto.ts";
import { openField } from "../project-crypto.ts";
import type { CfFetch } from "./identity.ts";
import { handleOAuth, type OAuthDeps } from "./oauth.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const ORIGIN = "https://mcp.example.com";
const REDIRECT = "http://localhost:9999/cb";
const CF_REDIRECT = `${ORIGIN}/oauth/callback`;

function toB64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function s256(verifier: string): Promise<string> {
  return toB64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

const VERIFIER = toB64Url(crypto.getRandomValues(new Uint8Array(48)));

type World = {
  env: Env;
  sqlite: SqliteDb;
  deps: OAuthDeps;
  cfTokenCalls: URLSearchParams[];
  /** Refresh token Cloudflare hands out next, and what the revoke endpoint does; revokes are recorded after they run. */
  cf: { refreshToken: string; revoke: "ok" | "500" | "throw"; revokes: { body: URLSearchParams; headers: Record<string, string>; rowsAtCall: number }[] };
  call(method: string, path: string, init?: { json?: unknown; form?: Record<string, string> }): Promise<Response>;
};

function setup(options: { accounts?: { id: string; name: string }[]; cfRefresh?: boolean } = {}): World {
  const { db, sqlite } = createFakeD1();
  const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  const env = {
    DB: db,
    TOKEN_ENCRYPTION_KEY: key,
    MCP_OAUTH_CLIENT_ID: "cf-mcp-client",
    MCP_OAUTH_CLIENT_SECRET: "cf-mcp-secret",
    MCP_OAUTH_REDIRECT_URI: CF_REDIRECT,
  } as Env;
  const accounts = options.accounts ?? [{ id: "cfa-a", name: "Alpha" }];
  const cfTokenCalls: URLSearchParams[] = [];
  const cf: World["cf"] = { refreshToken: "cf-refresh-secret", revoke: "ok", revokes: [] };
  const deps: OAuthDeps = {
    fetch: async (input, init) => {
      if (input === "https://dash.cloudflare.com/oauth2/revoke") {
        cf.revokes.push({
          body: init.body as URLSearchParams,
          headers: init.headers as Record<string, string>,
          rowsAtCall: (sqlite.prepare("SELECT count(*) AS n FROM oauth_codes").get() as { n: number }).n,
        });
        if (cf.revoke === "throw") throw new Error("network down");
        return cf.revoke === "500" ? Response.json({ error: "server_error" }, { status: 500 }) : new Response(null, { status: 200 });
      }
      assertEqual(input, "https://dash.cloudflare.com/oauth2/token", "cf token url");
      cfTokenCalls.push(init.body as URLSearchParams);
      const body: Record<string, string> = { access_token: "cf-access-secret", scope: "zone.read offline_access" };
      if (options.cfRefresh !== false) body.refresh_token = cf.refreshToken;
      return Response.json(body);
    },
    cfFetch: (async (_token: string, path: string) => {
      if (path === "/user") return { result: { id: "cf-user-1", email: "ada@example.com" } };
      if (path === "/accounts") return { result: accounts };
      throw new Error(`unexpected ${path}`);
    }) as CfFetch,
  };
  const call = (method: string, path: string, init: { json?: unknown; form?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = {};
    let body: string | undefined;
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(init.form).toString();
    }
    return handleOAuth(new Request(`${ORIGIN}${path}`, { method, headers, body }), env, deps).then((response) => {
      assert(response, `${method} ${path} was not handled`);
      return response;
    });
  };
  return { env, sqlite, deps, cfTokenCalls, cf, call };
}

async function registerClient(world: World, redirectUris: string[] = [REDIRECT]): Promise<string> {
  const response = await world.call("POST", "/oauth/register", { json: { client_name: "Cursor", redirect_uris: redirectUris } });
  assertEqual(response.status, 201, "register status");
  return ((await response.json()) as { client_id: string }).client_id;
}

function authorizePath(clientId: string, overrides: Record<string, string> = {}, challenge = ""): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "client-state",
    ...overrides,
  });
  return `/oauth/authorize?${params}`;
}

/** authorize -> Cloudflare callback; returns the code issued to the client. */
async function obtainCode(world: World, clientId: string, verifier = VERIFIER): Promise<string> {
  const authorized = await world.call("GET", authorizePath(clientId, {}, await s256(verifier)));
  assertEqual(authorized.status, 302, "authorize status");
  const cf = new URL(authorized.headers.get("location")!);
  const state = cf.searchParams.get("state")!;
  const callback = await world.call("GET", `/oauth/callback?code=cf-code&state=${state}`);
  assertEqual(callback.status, 302, "callback status");
  const back = new URL(callback.headers.get("location")!);
  assertEqual(back.origin + back.pathname, REDIRECT, "callback redirects to client");
  assertEqual(back.searchParams.get("state"), "client-state", "client state echoed");
  return back.searchParams.get("code")!;
}

function tokenForm(clientId: string, code: string, overrides: Record<string, string> = {}): Record<string, string> {
  return { grant_type: "authorization_code", client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: VERIFIER, ...overrides };
}

function count(sqlite: SqliteDb, table: string): number {
  return (sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
}

async function errorOf(response: Response): Promise<string> {
  return ((await response.json()) as { error: string }).error;
}

// routes are reachable through cloudRoutes
for (const [method, path] of [
  ["GET", "/.well-known/oauth-authorization-server"],
  ["GET", "/.well-known/oauth-protected-resource"],
  ["POST", "/oauth/register"],
  ["GET", "/oauth/authorize"],
  ["GET", "/oauth/callback"],
  ["POST", "/oauth/token"],
] as const) {
  assert(isCloudRoute(method, path), `${method} ${path} is in cloudRoutes`);
}
{
  const world = setup();
  const response = await handleOAuth(new Request(`${ORIGIN}/cloud/v1/templates`), world.env, world.deps);
  assertEqual(response, null, "non-oauth path falls through");
}

// well-known documents
{
  const world = setup();
  const as = (await (await world.call("GET", "/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
  assertEqual(as.issuer, ORIGIN, "as: issuer");
  assertEqual(as.authorization_endpoint, `${ORIGIN}/oauth/authorize`, "as: authorize");
  assertEqual(as.token_endpoint, `${ORIGIN}/oauth/token`, "as: token");
  assertEqual(as.registration_endpoint, `${ORIGIN}/oauth/register`, "as: register");
  assertEqual(JSON.stringify(as.code_challenge_methods_supported), '["S256"]', "as: S256 only");
  assertEqual(JSON.stringify(as.grant_types_supported), '["authorization_code","refresh_token"]', "as: grants");
  const pr = (await (await world.call("GET", "/.well-known/oauth-protected-resource")).json()) as Record<string, unknown>;
  assertEqual(pr.resource, `${ORIGIN}/mcp`, "pr: resource");
  assertEqual(JSON.stringify(pr.authorization_servers), JSON.stringify([ORIGIN]), "pr: authorization server");
}

// register validation
{
  const world = setup();
  assertEqual((await world.call("POST", "/oauth/register", { json: { redirect_uris: [] } })).status, 400, "register: empty uris");
  assertEqual((await world.call("POST", "/oauth/register", { json: { redirect_uris: ["javascript:alert(1)"] } })).status, 400, "register: unsafe scheme");
  assertEqual((await world.call("POST", "/oauth/register", { json: { redirect_uris: ["http://evil.example.com/cb"] } })).status, 400, "register: plain http non-loopback");
  assertEqual(count(world.sqlite, "oauth_clients"), 0, "register: nothing stored on failure");
  await registerClient(world);
  assertEqual(count(world.sqlite, "oauth_clients"), 1, "register: stored");
}

// authorize: unknown client and redirect mismatch never redirect
{
  const world = setup();
  const unknown = await world.call("GET", authorizePath("nope", {}, await s256(VERIFIER)));
  assertEqual(unknown.status, 400, "authorize: unknown client status");
  assertEqual(await errorOf(unknown), "invalid_client", "authorize: unknown client error");
  assertEqual(unknown.headers.get("location"), null, "authorize: unknown client not redirected");
  const clientId = await registerClient(world);
  const mismatch = await world.call("GET", authorizePath(clientId, { redirect_uri: "http://localhost:9999/other" }, await s256(VERIFIER)));
  assertEqual(mismatch.status, 400, "authorize: redirect mismatch status");
  assertEqual(mismatch.headers.get("location"), null, "authorize: redirect mismatch not redirected");
  assertEqual(count(world.sqlite, "oauth_pending"), 0, "authorize: nothing pending");
  const plain = await world.call("GET", authorizePath(clientId, { code_challenge_method: "plain" }, await s256(VERIFIER)));
  assertEqual(plain.status, 302, "authorize: plain challenge redirects error to client");
  assertEqual(new URL(plain.headers.get("location")!).searchParams.get("error"), "invalid_request", "authorize: plain refused");
}

// authorize redirects to Cloudflare with our own PKCE and state, stored hashed
{
  const world = setup();
  const clientId = await registerClient(world);
  const response = await world.call("GET", authorizePath(clientId, {}, await s256(VERIFIER)));
  const cf = new URL(response.headers.get("location")!);
  assertEqual(cf.origin + cf.pathname, "https://dash.cloudflare.com/oauth2/auth", "authorize: cloudflare auth url");
  assertEqual(cf.searchParams.get("client_id"), "cf-mcp-client", "authorize: MCP client id");
  assertEqual(cf.searchParams.get("redirect_uri"), CF_REDIRECT, "authorize: MCP redirect uri");
  assertEqual(cf.searchParams.get("code_challenge_method"), "S256", "authorize: cf pkce method");
  const state = cf.searchParams.get("state")!;
  const row = world.sqlite.prepare("SELECT * FROM oauth_pending").get() as Record<string, string>;
  assert(row.state_hash !== state, "authorize: state stored hashed");
  assert(row.cf_code_verifier!.startsWith("p1."), "authorize: verifier sealed at rest");
  assertEqual(cf.searchParams.get("code_challenge"), await s256(await openField(world.env.TOKEN_ENCRYPTION_KEY, "oauth_pending.cf_code_verifier", row.cf_code_verifier!)), "authorize: cf challenge from our verifier");
  assert(row.code_challenge !== cf.searchParams.get("code_challenge"), "authorize: client challenge kept separate");
}

// happy path: authorize -> callback -> token -> refresh
{
  const world = setup();
  const clientId = await registerClient(world);
  const code = await obtainCode(world, clientId);
  assertEqual(world.cfTokenCalls.length, 1, "happy: one cloudflare exchange");
  assertEqual(world.cfTokenCalls[0]!.get("client_secret"), "cf-mcp-secret", "happy: MCP cloudflare client used");
  assertEqual(count(world.sqlite, "oauth_pending"), 0, "happy: pending consumed");
  assertEqual(count(world.sqlite, "cf_connections"), 1, "happy: connection created");

  const response = await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code) });
  assertEqual(response.status, 200, "happy: token status");
  assertEqual(response.headers.get("cache-control"), "no-store", "happy: no-store");
  const issued = (await response.json()) as { access_token: string; refresh_token: string; token_type: string; expires_in: number };
  assertEqual(issued.token_type, "Bearer", "happy: bearer");
  assertEqual(issued.expires_in, 3600, "happy: 1h access token");

  const hash = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(issued.access_token))));
  const access = world.sqlite.prepare("SELECT * FROM access_tokens WHERE token_hash = ?").get(hash) as Record<string, string> | undefined;
  assert(access, "happy: access token row keyed by hash");
  const conn = world.sqlite.prepare("SELECT * FROM cf_connections").get() as Record<string, string>;
  assertEqual(access.connection_id, conn.id, "happy: bound to connection");
  assertEqual(access.client_id, clientId, "happy: bound to client");
  const lifetime = Date.parse(access.expires_at!) - Date.parse(access.created_at!);
  assert(Math.abs(lifetime - 3600_000) < 1000, "happy: access token lasts an hour");
  const refreshRow = world.sqlite.prepare("SELECT expires_at FROM refresh_tokens").get() as { expires_at: string };
  assert(Math.abs(Date.parse(refreshRow.expires_at) - Date.now() - 30 * 86400_000) < 5000, "happy: refresh lasts 30 days");

  for (const table of ["access_tokens", "refresh_tokens", "oauth_codes", "oauth_pending", "cf_connections"]) {
    const dump = JSON.stringify(world.sqlite.prepare(`SELECT * FROM ${table}`).all());
    assert(!dump.includes(issued.access_token), `happy: access token not stored in ${table}`);
    assert(!dump.includes(issued.refresh_token), `happy: refresh token not stored in ${table}`);
    assert(!dump.includes(code), `happy: code not stored in ${table}`);
    assert(!dump.includes("cf-refresh-secret") && !dump.includes("cf-access-secret"), `happy: cloudflare tokens not plaintext in ${table}`);
  }
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// replayed code
{
  const world = setup();
  const clientId = await registerClient(world);
  const code = await obtainCode(world, clientId);
  assertEqual((await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code) })).status, 200, "replay: first use");
  const second = await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code) });
  assertEqual(second.status, 400, "replay: second status");
  assertEqual(await errorOf(second), "invalid_grant", "replay: second error");
  assertEqual(count(world.sqlite, "oauth_codes"), 0, "replay: code deleted");
  // Recorded limitation: the code row is deleted on first use and keeps no family, so a replay cannot find
  // the tokens it minted. They stay valid; revoking them would need a tombstone, which is outside this phase.
  assertEqual(count(world.sqlite, "access_tokens"), 1, "replay: tokens from the first use are not revoked (documented gap)");
  assertEqual(count(world.sqlite, "refresh_tokens"), 1, "replay: refresh token from the first use is not revoked (documented gap)");
}

// expired code
{
  const world = setup();
  const clientId = await registerClient(world);
  const code = await obtainCode(world, clientId);
  world.sqlite.exec("UPDATE oauth_codes SET expires_at = '2000-01-01T00:00:00.000Z'");
  const response = await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code) });
  assertEqual(await errorOf(response), "invalid_grant", "expired code: error");
  assertEqual(count(world.sqlite, "access_tokens"), 0, "expired code: no token");
  assertEqual(count(world.sqlite, "oauth_codes"), 0, "expired code: deleted");
}

// PKCE mismatch burns the code
{
  const world = setup();
  const clientId = await registerClient(world);
  const code = await obtainCode(world, clientId);
  const wrong = toB64Url(crypto.getRandomValues(new Uint8Array(48)));
  const response = await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code, { code_verifier: wrong }) });
  assertEqual(response.status, 400, "pkce mismatch: status");
  assertEqual(await errorOf(response), "invalid_grant", "pkce mismatch: error");
  assertEqual(count(world.sqlite, "access_tokens"), 0, "pkce mismatch: no token");
  const retry = await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code) });
  assertEqual(retry.status, 400, "pkce mismatch: code cannot be retried");
}

// missing / malformed code_verifier
{
  const world = setup();
  const clientId = await registerClient(world);
  const code = await obtainCode(world, clientId);
  const missing = await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code, { code_verifier: "" }) });
  assertEqual(missing.status, 400, "missing verifier: status");
  assertEqual(await errorOf(missing), "invalid_request", "missing verifier: error");
  const short = await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code, { code_verifier: "short" }) });
  assertEqual(await errorOf(short), "invalid_request", "short verifier: error");
  assertEqual(count(world.sqlite, "oauth_codes"), 1, "verifier rejected before the code is spent");
  assertEqual((await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code) })).status, 200, "valid verifier still works");
}

// redirect URI mismatch on token; unknown client on token
{
  const world = setup();
  const clientId = await registerClient(world, [REDIRECT, "http://localhost:9999/other"]);
  const code = await obtainCode(world, clientId);
  const mismatch = await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code, { redirect_uri: "http://localhost:9999/other" }) });
  assertEqual(mismatch.status, 400, "token redirect mismatch: status");
  assertEqual(await errorOf(mismatch), "invalid_grant", "token redirect mismatch: error");
  assertEqual(count(world.sqlite, "access_tokens"), 0, "token redirect mismatch: no token");
  const unknown = await world.call("POST", "/oauth/token", { form: tokenForm("nope", code) });
  assertEqual(unknown.status, 401, "token unknown client: status");
  assertEqual(await errorOf(unknown), "invalid_client", "token unknown client: error");
}

// code issued to another client is refused
{
  const world = setup();
  const clientA = await registerClient(world);
  const clientB = await registerClient(world);
  const code = await obtainCode(world, clientA);
  const response = await world.call("POST", "/oauth/token", { form: tokenForm(clientB, code) });
  assertEqual(await errorOf(response), "invalid_grant", "cross-client code: refused");
}

// refresh rotation, then reuse revokes the chain
{
  const world = setup();
  const clientId = await registerClient(world);
  const code = await obtainCode(world, clientId);
  const first = (await (await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code) })).json()) as { access_token: string; refresh_token: string };
  const rotated = await world.call("POST", "/oauth/token", {
    form: { grant_type: "refresh_token", client_id: clientId, refresh_token: first.refresh_token },
  });
  assertEqual(rotated.status, 200, "rotation: status");
  const second = (await rotated.json()) as { access_token: string; refresh_token: string };
  assert(second.refresh_token !== first.refresh_token, "rotation: new refresh token");
  assert(second.access_token !== first.access_token, "rotation: new access token");
  assertEqual(count(world.sqlite, "refresh_tokens"), 2, "rotation: old row kept marked rotated");
  assertEqual((world.sqlite.prepare("SELECT count(*) AS n FROM refresh_tokens WHERE rotated_at IS NOT NULL").get() as { n: number }).n, 1, "rotation: old marked");

  const reuse = await world.call("POST", "/oauth/token", {
    form: { grant_type: "refresh_token", client_id: clientId, refresh_token: first.refresh_token },
  });
  assertEqual(reuse.status, 400, "reuse: status");
  assertEqual(await errorOf(reuse), "invalid_grant", "reuse: error");
  assertEqual(count(world.sqlite, "refresh_tokens"), 0, "reuse: refresh chain revoked");
  assertEqual(count(world.sqlite, "access_tokens"), 0, "reuse: access tokens revoked");
  const afterRevoke = await world.call("POST", "/oauth/token", {
    form: { grant_type: "refresh_token", client_id: clientId, refresh_token: second.refresh_token },
  });
  assertEqual(afterRevoke.status, 400, "reuse: newest refresh token no longer works");
}

// migrations leave no token without a family
{
  const world = setup();
  const clientId = await registerClient(world);
  const code = await obtainCode(world, clientId);
  await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code) });
  for (const table of ["access_tokens", "refresh_tokens"]) {
    assertEqual((world.sqlite.prepare(`SELECT count(*) AS n FROM ${table} WHERE family_id IS NULL`).get() as { n: number }).n, 0, `${table}: no NULL family`);
  }
  // Backfill statement from 0014 gives pre-existing tokens their own family.
  world.sqlite.exec("INSERT INTO refresh_tokens (token_hash, client_id, account_id, org_id, connection_id, expires_at) VALUES ('old', 'c', 'a', 'o', 'x', '2999-01-01')");
  world.sqlite.exec("UPDATE refresh_tokens SET family_id = token_hash WHERE family_id IS NULL");
  assertEqual((world.sqlite.prepare("SELECT family_id FROM refresh_tokens WHERE token_hash = 'old'").get() as { family_id: string }).family_id, "old", "backfill: own family");
}

// old "tokens:" pending rows are removed by 0013 and cannot be read as a verifier
{
  const world = setup({ accounts: [{ id: "cfa-a", name: "Alpha" }, { id: "cfa-b", name: "Beta" }] });
  const clientId = await registerClient(world);
  const authorized = await world.call("GET", authorizePath(clientId, {}, await s256(VERIFIER)));
  const state = new URL(authorized.headers.get("location")!).searchParams.get("state")!;
  await world.call("GET", `/oauth/callback?code=cf-code&state=${state}`);
  const row = world.sqlite.prepare("SELECT cf_code_verifier, cf_tokens_enc FROM oauth_pending").get() as { cf_code_verifier: string; cf_tokens_enc: string | null };
  assert(!row.cf_code_verifier.startsWith("tokens:"), "pending: verifier column keeps only a verifier");
  assert(row.cf_tokens_enc, "pending: tokens parked in cf_tokens_enc");
  // A row left by the previous release is deleted by the 0013 statement; run it on one.
  world.sqlite.exec("DELETE FROM oauth_pending");
  world.sqlite.exec("INSERT INTO oauth_pending (state_hash, client_id, redirect_uri, code_challenge, cf_code_verifier, expires_at) VALUES ('h', 'c', 'r', 'ch', 'tokens:abc', '2999-01-01')");
  world.sqlite.exec("DELETE FROM oauth_pending WHERE cf_code_verifier LIKE 'tokens:%'");
  assertEqual(count(world.sqlite, "oauth_pending"), 0, "pending: old prefixed row removed");
  const stale = await world.call("POST", "/oauth/callback", { form: { state: "anything", cf_account_id: "cfa-b" } });
  assertEqual(stale.status, 400, "pending: removed row fails as invalid state");
}

// families: reuse in session A leaves session B alone
{
  const world = setup();
  const clientId = await registerClient(world);
  const redeem = async () =>
    (await (await world.call("POST", "/oauth/token", { form: tokenForm(clientId, await obtainCode(world, clientId)) })).json()) as { access_token: string; refresh_token: string };
  const sessionA = await redeem();
  const sessionB = await redeem();
  const refresh = async (refreshToken: string) =>
    world.call("POST", "/oauth/token", { form: { grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken } });
  const rotatedA = (await (await refresh(sessionA.refresh_token)).json()) as { access_token: string; refresh_token: string };
  const familyOf = async (token: string) =>
    (world.sqlite.prepare("SELECT family_id FROM access_tokens WHERE token_hash = ?").get(toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))))) as { family_id: string }).family_id;
  assertEqual(await familyOf(rotatedA.access_token), await familyOf(sessionA.access_token), "family: carried through rotation");
  assert((await familyOf(sessionA.access_token)) !== (await familyOf(sessionB.access_token)), "family: sessions differ");

  assertEqual((await refresh(sessionA.refresh_token)).status, 400, "family: reuse in A refused");
  assertEqual(await accessTokenCount(world, sessionA.access_token), 0, "family: A access revoked");
  assertEqual(await accessTokenCount(world, rotatedA.access_token), 0, "family: A rotated access revoked");
  assertEqual((await refresh(rotatedA.refresh_token)).status, 400, "family: A newest refresh revoked");
  assertEqual(await accessTokenCount(world, sessionB.access_token), 1, "family: B access token still present");
  assertEqual((await refresh(sessionB.refresh_token)).status, 200, "family: B refresh still works");
}

async function accessTokenCount(world: World, token: string): Promise<number> {
  const hash = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
  return (world.sqlite.prepare("SELECT count(*) AS n FROM access_tokens WHERE token_hash = ?").get(hash) as { n: number }).n;
}

// refresh: expired, wrong client
{
  const world = setup();
  const clientId = await registerClient(world);
  const other = await registerClient(world);
  const code = await obtainCode(world, clientId);
  const issued = (await (await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code) })).json()) as { refresh_token: string };
  const wrongClient = await world.call("POST", "/oauth/token", { form: { grant_type: "refresh_token", client_id: other, refresh_token: issued.refresh_token } });
  assertEqual(await errorOf(wrongClient), "invalid_grant", "refresh: wrong client refused");
  world.sqlite.exec("UPDATE refresh_tokens SET expires_at = '2000-01-01T00:00:00.000Z'");
  const expired = await world.call("POST", "/oauth/token", { form: { grant_type: "refresh_token", client_id: clientId, refresh_token: issued.refresh_token } });
  assertEqual(await errorOf(expired), "invalid_grant", "refresh: expired refused");
}

// expired pending state is rejected and removed
{
  const world = setup();
  const clientId = await registerClient(world);
  const authorized = await world.call("GET", authorizePath(clientId, {}, await s256(VERIFIER)));
  const state = new URL(authorized.headers.get("location")!).searchParams.get("state")!;
  world.sqlite.exec("UPDATE oauth_pending SET expires_at = '2000-01-01T00:00:00.000Z'");
  const response = await world.call("GET", `/oauth/callback?code=cf-code&state=${state}`);
  assertEqual(response.status, 400, "expired pending: status");
  assertEqual(world.cfTokenCalls.length, 0, "expired pending: no cloudflare exchange");
  assertEqual(count(world.sqlite, "oauth_pending"), 0, "expired pending: deleted");
}

// replayed callback is rejected
{
  const world = setup();
  const clientId = await registerClient(world);
  const authorized = await world.call("GET", authorizePath(clientId, {}, await s256(VERIFIER)));
  const state = new URL(authorized.headers.get("location")!).searchParams.get("state")!;
  assertEqual((await world.call("GET", `/oauth/callback?code=cf-code&state=${state}`)).status, 302, "callback replay: first");
  assertEqual((await world.call("GET", `/oauth/callback?code=cf-code&state=${state}`)).status, 400, "callback replay: second");
  assertEqual(world.cfTokenCalls.length, 1, "callback replay: one exchange");
}

// missing Cloudflare refresh token fails clearly and mints nothing
{
  const world = setup({ cfRefresh: false });
  const clientId = await registerClient(world);
  const authorized = await world.call("GET", authorizePath(clientId, {}, await s256(VERIFIER)));
  const state = new URL(authorized.headers.get("location")!).searchParams.get("state")!;
  const response = await world.call("GET", `/oauth/callback?code=cf-code&state=${state}`);
  const back = new URL(response.headers.get("location")!);
  assertEqual(back.searchParams.get("error"), "server_error", "no refresh: error to client");
  assert(/offline_access/.test(back.searchParams.get("error_description")!), "no refresh: explains offline_access");
  assert(!response.headers.get("location")!.includes("cf-access-secret"), "no refresh: no token leaked");
  assertEqual(count(world.sqlite, "oauth_codes"), 0, "no refresh: no code");
  assertEqual(count(world.sqlite, "cf_connections"), 0, "no refresh: no connection");
}

/** Runs `fn` with console.error captured; returns the logged lines. */
async function captureErrors(fn: () => Promise<void>): Promise<string[]> {
  const real = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await fn();
  } finally {
    console.error = real;
  }
  return lines;
}

// task 2: Cloudflare's error_description is logged sanitized and never reaches the client
{
  const world = setup();
  const clientId = await registerClient(world);
  const authorized = await world.call("GET", authorizePath(clientId, {}, await s256(VERIFIER)));
  const state = new URL(authorized.headers.get("location")!).searchParams.get("state")!;
  const description = `request forbidden\nline two\r\n\tTABBED ${"x".repeat(400)}`;
  let location = "";
  const lines = await captureErrors(async () => {
    const response = await world.call("GET", `/oauth/callback?error=request_forbidden&error_description=${encodeURIComponent(description)}&state=${state}`);
    location = response.headers.get("location")!;
  });
  const line = lines.find((entry) => entry.startsWith("mcp_oauth_cloudflare_rejected"))!;
  assert(line, "callback error: logged");
  assert(line.includes("request_forbidden") && line.includes("request forbidden line two"), "callback error: code and description logged");
  assert(!/[\n\r\t]/.test(line), "callback error: one line");
  const logged = line.slice(line.indexOf("request_forbidden ") + "request_forbidden ".length);
  assert(logged.length > 0 && logged.length <= 200, `callback error: description at most 200 chars, got ${logged.length}`);
  assert(!location.includes("forbidden") && !location.includes("line%20two") && !location.includes("xxxx"), "callback error: description not in client redirect");
  assertEqual(new URL(location).searchParams.get("error_description"), "Cloudflare sign-in was not completed", "callback error: fixed client message");
}

// task 2: the code-exchange failure log carries the sanitized description too
{
  const world = setup();
  const failing: OAuthDeps = {
    ...world.deps,
    fetch: async () => Response.json({ error: "invalid_request", error_description: `bad\ncode ${"y".repeat(400)}` }, { status: 400 }),
  };
  const clientId = await registerClient(world);
  const authorized = await world.call("GET", authorizePath(clientId, {}, await s256(VERIFIER)));
  const state = new URL(authorized.headers.get("location")!).searchParams.get("state")!;
  let location = "";
  const lines = await captureErrors(async () => {
    const response = await handleOAuth(new Request(`${ORIGIN}/oauth/callback?code=cf-code&state=${state}`), world.env, failing);
    location = response!.headers.get("location")!;
  });
  const line = lines.find((entry) => entry.startsWith("mcp_oauth_cloudflare_exchange_failed"))!;
  assert(line && line.includes("400 invalid_request bad code"), "exchange failure: description logged on one line");
  assert(!/[\n\r]/.test(line) && line.length <= "mcp_oauth_cloudflare_exchange_failed 400 invalid_request ".length + 200, "exchange failure: capped");
  assert(!location.includes("bad") && !location.includes("yyyy"), "exchange failure: description not in client redirect");
}

// task 3: reconnect with a new Cloudflare token revokes the replaced one once, after the batch
async function connect(world: World, clientId: string): Promise<void> {
  await obtainCode(world, clientId);
}
function storedClient(world: World): string | null {
  return (world.sqlite.prepare("SELECT token_client AS c FROM cf_connections").get() as { c: string | null }).c;
}
{
  const world = setup();
  const clientId = await registerClient(world);
  await connect(world, clientId);
  assertEqual(storedClient(world), "mcp", "token_client written on first MCP sign-in");
  assertEqual(world.cf.revokes.length, 0, "first sign-in: nothing to revoke");
  world.cf.refreshToken = "cf-refresh-second";
  await connect(world, clientId);
  assertEqual(world.cf.revokes.length, 1, "reconnect: one revoke");
  const revoke = world.cf.revokes[0]!;
  assertEqual(revoke.body.get("token"), "cf-refresh-secret", "reconnect: revokes the old token");
  assertEqual(revoke.body.get("token_type_hint"), "refresh_token", "reconnect: hint");
  assertEqual(revoke.body.get("client_id"), "cf-mcp-client", "reconnect: MCP client credentials");
  const stored = world.sqlite.prepare("SELECT refresh_token_enc FROM cf_connections").get() as { refresh_token_enc: string };
  assertEqual(await decryptToken(world.env.TOKEN_ENCRYPTION_KEY, stored.refresh_token_enc), "cf-refresh-second", "reconnect: new token stored");
  assertEqual(revoke.rowsAtCall, 2, "reconnect: revoke runs after the sign-in batch and the code insert");
  // same token again: no further revoke
  await connect(world, clientId);
  assertEqual(world.cf.revokes.length, 1, "same token: no revoke");
}

// task 3: revoke failure or throw still completes sign-in and logs status and code only
for (const mode of ["500", "throw"] as const) {
  const world = setup();
  const clientId = await registerClient(world);
  await connect(world, clientId);
  world.cf.refreshToken = "cf-refresh-second";
  world.cf.revoke = mode;
  const lines = await captureErrors(() => connect(world, clientId));
  const line = lines.find((entry) => entry.startsWith("cf_refresh_token_revoke_failed"));
  assert(line, `revoke ${mode}: failure logged`);
  assert(!line.includes("cf-refresh"), `revoke ${mode}: token not logged`);
  if (mode === "500") assert(line.includes("500 server_error"), "revoke 500: status and code logged");
  assertEqual(count(world.sqlite, "oauth_codes"), 2, `revoke ${mode}: sign-in completed`);
}

// task 3: skipped when the old token_client is NULL or 'dashboard', or a dashboard session still holds it
for (const [label, prepare] of [
  ["NULL", (world: World) => world.sqlite.exec("UPDATE cf_connections SET token_client = NULL")],
  ["dashboard", (world: World) => world.sqlite.exec("UPDATE cf_connections SET token_client = 'dashboard'")],
  [
    "held by a dashboard session",
    (world: World) => world.sqlite.exec(
      // The dashboard token is sealed per session; the revoke guard matches it by sha256 (sha256("cf-refresh-secret")).
      `INSERT INTO connections (id, account_id, refresh_token, refresh_token_hash, cf_connection_id, created_at, updated_at)
       SELECT 'sess', 'cfa-a', 's1.sealed', '0cf901553aa2d3cb4ccb8952fc8c379c17a7eb5c76f721afa108027fea88461f', id, '2026-01-01', '2026-01-01' FROM cf_connections`,
    ),
  ],
] as const) {
  const world = setup();
  const clientId = await registerClient(world);
  await connect(world, clientId);
  prepare(world);
  world.cf.refreshToken = "cf-refresh-second";
  const lines = await captureErrors(() => connect(world, clientId));
  assertEqual(world.cf.revokes.length, 0, `skip (${label}): no revoke call`);
  assert(lines.some((entry) => entry.startsWith("cf_refresh_token_revoke_skipped")), `skip (${label}): logged`);
  assertEqual(count(world.sqlite, "oauth_codes"), 2, `skip (${label}): sign-in completed`);
  assertEqual(storedClient(world), "mcp", `skip (${label}): upsert records the new token as mcp`);
}

// several Cloudflare accounts: explicit picker, then resume
{
  const world = setup({ accounts: [{ id: "cfa-a", name: "Alpha <b>" }, { id: "cfa-b", name: "Beta" }] });
  const clientId = await registerClient(world);
  const authorized = await world.call("GET", authorizePath(clientId, {}, await s256(VERIFIER)));
  const state = new URL(authorized.headers.get("location")!).searchParams.get("state")!;
  const picker = await world.call("GET", `/oauth/callback?code=cf-code&state=${state}`);
  assertEqual(picker.status, 200, "picker: rendered");
  const html = await picker.text();
  assert(html.includes("Alpha &lt;b&gt;") && html.includes('value="cfa-b"'), "picker: lists accounts, escaped");
  assert(!/<script/i.test(html), "picker: no script");
  assertEqual(count(world.sqlite, "cf_connections"), 0, "picker: nothing connected until a choice is made");
  assert(!JSON.stringify(world.sqlite.prepare("SELECT * FROM oauth_pending").all()).includes("cf-refresh-secret"), "picker: parked tokens encrypted");

  const bad = await world.call("POST", "/oauth/callback", { form: { state: "bogus", cf_account_id: "cfa-b" } });
  assertEqual(bad.status, 400, "picker: unknown state refused");
  const unknownAccount = await world.call("POST", "/oauth/callback", { form: { state, cf_account_id: "cfa-zzz" } });
  assertEqual(new URL(unknownAccount.headers.get("location")!).searchParams.get("error"), "access_denied", "picker: account not on user refused");
  assertEqual(count(world.sqlite, "oauth_codes"), 0, "picker: no code for a bad choice");

  const world2 = setup({ accounts: [{ id: "cfa-a", name: "Alpha" }, { id: "cfa-b", name: "Beta" }] });
  const clientId2 = await registerClient(world2);
  const authorized2 = await world2.call("GET", authorizePath(clientId2, {}, await s256(VERIFIER)));
  const state2 = new URL(authorized2.headers.get("location")!).searchParams.get("state")!;
  await world2.call("GET", `/oauth/callback?code=cf-code&state=${state2}`);
  const chosen = await world2.call("POST", "/oauth/callback", { form: { state: state2, cf_account_id: "cfa-b" } });
  assertEqual(chosen.status, 302, "picker: choice resumes flow");
  const code = new URL(chosen.headers.get("location")!).searchParams.get("code")!;
  assert(code, "picker: code issued");
  const conn = world2.sqlite.prepare("SELECT cf_account_id FROM cf_connections").get() as { cf_account_id: string };
  assertEqual(conn.cf_account_id, "cfa-b", "picker: chosen account connected");
  assertEqual((await world2.call("POST", "/oauth/callback", { form: { state: state2, cf_account_id: "cfa-b" } })).status, 400, "picker: submit is single use");
  assertEqual((await world2.call("POST", "/oauth/token", { form: tokenForm(clientId2, code) })).status, 200, "picker: code redeemable");
}

// org picker: one org mints at once; several orgs park the signed identity and ask
{
  const seedOrgs = (world: World, extra: [string, string, string][]) => {
    world.sqlite.exec(`INSERT INTO accounts (id, email, created_at, cf_user_id, updated_at) VALUES ('acct-seed', 'ada@example.com', '2026-01-01', 'cf-user-1', '2026-01-01')`);
    world.sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org-personal', 'ada@example.com', '2026-01-01', 'acct-seed')`);
    world.sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-personal', 'acct-seed', 'owner', '2026-01-01')`);
    world.sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('acct-other', 'other@example.com', '2026-01-01')`);
    for (const [id, name, role] of extra) {
      world.sqlite.exec(`INSERT INTO organizations (id, name, created_at) VALUES ('${id}', '${name}', '2026-01-01')`);
      world.sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('${id}', 'acct-seed', '${role}', '2026-01-01')`);
    }
    world.sqlite.exec(`INSERT INTO organizations (id, name, created_at) VALUES ('org-foreign', 'Foreign', '2026-01-01')`);
    world.sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-foreign', 'acct-other', 'owner', '2026-01-01')`);
  };
  const start = async (world: World) => {
    const clientId = await registerClient(world);
    const authorized = await world.call("GET", authorizePath(clientId, {}, await s256(VERIFIER)));
    const state = new URL(authorized.headers.get("location")!).searchParams.get("state")!;
    return { clientId, state };
  };

  // one membership: no picker, code minted as before
  {
    const world = setup();
    seedOrgs(world, []);
    const { clientId, state } = await start(world);
    const response = await world.call("GET", `/oauth/callback?code=cf-code&state=${state}`);
    assertEqual(response.status, 302, "one org: redirect with a code");
    const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
    assert(code, "one org: code issued");
    const row = world.sqlite.prepare("SELECT org_id FROM oauth_codes").get() as { org_id: string };
    assertEqual(row.org_id, "org-personal", "one org: personal org");
    assertEqual(count(world.sqlite, "oauth_pending"), 0, "one org: pending claimed");
    assertEqual((await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code) })).status, 200, "one org: redeemable");
  }

  // two orgs
  {
    const world = setup();
    seedOrgs(world, [["org-team", `Team <b>"x"</b>`.replace(/"/g, ""), "member"]]);
    const { clientId, state } = await start(world);
    const picker = await world.call("GET", `/oauth/callback?code=cf-code&state=${state}`);
    assertEqual(picker.status, 200, "two orgs: picker rendered");
    assertEqual(picker.headers.get("content-security-policy"), "default-src 'none'; style-src 'unsafe-inline'", "picker CSP");
    const html = await picker.text();
    assert(!/<script/i.test(html), "picker: no script");
    assert(html.includes("Team &lt;b&gt;x&lt;/b&gt; (member)") && !html.includes("<b>x"), "picker: org name escaped, role shown");
    assert(html.indexOf('value="org-personal"') < html.indexOf('value="org-team"'), "picker: personal org first");
    assertEqual(count(world.sqlite, "oauth_codes"), 0, "picker: no code yet");
    const parked = world.sqlite.prepare("SELECT cf_tokens_enc, signed_account_id, signed_connection_id FROM oauth_pending").get() as Record<string, string | null>;
    assertEqual(parked.cf_tokens_enc, null, "picker: tokens cleared");
    assertEqual(parked.signed_account_id, "acct-seed", "picker: signed account parked");
    assert(parked.signed_connection_id, "picker: signed connection parked");

    // a replayed Cloudflare callback is refused and does not mint
    const replay = await world.call("GET", `/oauth/callback?code=cf-code&state=${state}`);
    assertEqual(replay.status, 400, "replayed callback refused");
    assertEqual(world.cfTokenCalls.length, 1, "replay made no second token exchange");

    // not a member of the org (and a bogus state)
    const foreign = await world.call("POST", "/oauth/callback", { form: { state, org_id: "org-foreign" } });
    assertEqual(foreign.status, 400, "non-member org_id refused");
    assertEqual(await errorOf(foreign), "invalid_request", "invalid_state error");
    assertEqual((await world.call("POST", "/oauth/callback", { form: { state: "bogus", org_id: "org-team" } })).status, 400, "unknown state refused");
    assertEqual(count(world.sqlite, "oauth_codes"), 0, "no code for a bad choice");

    // chosen org, double submit mints one code
    const [first, second] = await Promise.all([
      world.call("POST", "/oauth/callback", { form: { state, org_id: "org-team" } }),
      world.call("POST", "/oauth/callback", { form: { state, org_id: "org-team" } }),
    ]);
    assertEqual([first.status, second.status].sort().join(","), "302,400", "double submit: one wins");
    assertEqual(count(world.sqlite, "oauth_codes"), 1, "double submit: one code");
    const winner = first.status === 302 ? first : second;
    const code = new URL(winner.headers.get("location")!).searchParams.get("code")!;
    assertEqual((await world.call("POST", "/oauth/callback", { form: { state, org_id: "org-team" } })).status, 400, "submit is single use");
    const issued = await world.call("POST", "/oauth/token", { form: tokenForm(clientId, code) });
    assertEqual(issued.status, 200, "chosen org: code redeemable");
    const access = world.sqlite.prepare("SELECT org_id, account_id FROM access_tokens").get() as { org_id: string; account_id: string };
    assertEqual(access.org_id, "org-team", "minted token has the chosen org");
    assertEqual(access.account_id, "acct-seed", "minted token has the signed account");
    const conn = world.sqlite.prepare("SELECT id FROM cf_connections").get() as { id: string };
    const bound = world.sqlite.prepare("SELECT connection_id FROM access_tokens").get() as { connection_id: string };
    assertEqual(bound.connection_id, conn.id, "minted token has the signed connection");
  }
}

// refresh: a removed member is refused and the family is revoked
{
  const world = setup();
  const clientId = await registerClient(world);
  const issued = (await (await world.call("POST", "/oauth/token", { form: tokenForm(clientId, await obtainCode(world, clientId)) })).json()) as { access_token: string; refresh_token: string };
  const grant = world.sqlite.prepare("SELECT account_id, org_id FROM refresh_tokens").get() as { account_id: string; org_id: string };
  world.sqlite.prepare("DELETE FROM memberships WHERE org_id = ? AND account_id = ?").run(grant.org_id, grant.account_id);
  const refused = await world.call("POST", "/oauth/token", { form: { grant_type: "refresh_token", client_id: clientId, refresh_token: issued.refresh_token } });
  assertEqual(await errorOf(refused), "invalid_grant", "removed member: refresh refused");
  assertEqual(count(world.sqlite, "refresh_tokens"), 0, "removed member: family refresh tokens revoked");
  assertEqual(await accessTokenCount(world, issued.access_token), 0, "removed member: family access token revoked");
}

// unconfigured server fails closed, with no fallback to the dashboard client pair
{
  const world = setup();
  const env = { ...world.env, MCP_OAUTH_CLIENT_ID: undefined, OAUTH_CLIENT_ID: "dash", OAUTH_CLIENT_SECRET: "dash-secret" } as Env;
  const response = await handleOAuth(new Request(`${ORIGIN}/oauth/authorize?client_id=x`), env, world.deps);
  assertEqual(response!.status, 503, "unconfigured: 503");
}

console.log("oauth tests passed");
