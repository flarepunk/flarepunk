import type { Env } from "../env.ts";
import { openGrant } from "../connect.ts";
import { decryptToken, encryptToken } from "./crypto.ts";
import { agentReconnectNeeded, refreshCfConnection } from "./connection-tokens.ts";
import { createFakeD1, type SqliteDb } from "./fake-d1.ts";
import { openForSession, sealForSession, SEAL_REFRESH_TOKEN } from "../session-crypto.ts";

const cases: [string, () => Promise<void>][] = [];
function test(name: string, fn: () => Promise<void>): void {
  cases.push([name, fn]);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const NOW = new Date().toISOString();
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function setup(withKey: boolean) {
  const { db, sqlite } = createFakeD1();
  const env = {
    DB: db,
    OAUTH_CLIENT_ID: "dash-id",
    OAUTH_CLIENT_SECRET: "dash-secret",
    MCP_OAUTH_CLIENT_ID: "mcp-id",
    MCP_OAUTH_CLIENT_SECRET: "mcp-secret",
    MCP_OAUTH_REDIRECT_URI: "https://mcp.example.com/cb",
    ...(withKey ? { TOKEN_ENCRYPTION_KEY: KEY } : {}),
  } as Env;
  sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('acct', 'a@x.com', '${NOW}')`);
  sqlite.prepare(
    "INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, created_at, updated_at) VALUES ('cfc', 'acct', 'u', 'a', ?, 's', ?, ?)",
  ).run(await encryptToken(KEY, "R0"), NOW, NOW);
  return { env, sqlite };
}

async function addSession(sqlite: SqliteDb, cookie: string, refreshToken: string, linked: boolean): Promise<Request> {
  cookies.push(cookie);
  sqlite
    .prepare("INSERT INTO connections (id, account_id, refresh_token, refresh_token_hash, cf_connection_id, created_at, updated_at) VALUES (?, 'cf-acct', ?, ?, ?, ?, ?)")
    .run(await sha256Hex(cookie), await sealForSession(cookie, SEAL_REFRESH_TOKEN, refreshToken), await sha256Hex(refreshToken), linked ? "cfc" : null, NOW, NOW);
  return new Request("https://dash.example.com/cloud/v1/connect/workers", { headers: { cookie: `fp_connect=${cookie}` } });
}

/** Stubs the Cloudflare token endpoint: asserts the refresh token sent, answers with a rotated one. */
function stubTokenEndpoint(expected: string, rotatedTo: string, clientId: string): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: { body: URLSearchParams }) => {
    assertEqual(init.body.get("refresh_token"), expected, "refresh token sent to Cloudflare");
    assertEqual(init.body.get("client_id"), clientId, "client used");
    return Response.json({ access_token: `access-for-${rotatedTo}`, refresh_token: rotatedTo, expires_in: 3600 });
  }) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

async function stored(sqlite: SqliteDb, key = KEY): Promise<string> {
  return decryptToken(key, (sqlite.prepare("SELECT refresh_token_enc AS e FROM cf_connections WHERE id = 'cfc'").get() as { e: string }).e);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const cookies: string[] = [];
/** Opens the newest session's sealed token with its cookie; a raw D1 read alone must not reveal it. */
async function sessionToken(sqlite: SqliteDb): Promise<string | null> {
  const sealed = (sqlite.prepare("SELECT refresh_token AS t FROM connections ORDER BY created_at DESC, rowid DESC LIMIT 1").get() as { t: string }).t;
  assert(!["D0", "D1", "RU", "RU2", "R0", "R1"].includes(sealed), "session token is sealed at rest");
  return openForSession(cookies[cookies.length - 1], SEAL_REFRESH_TOKEN, sealed);
}

function cfRow(sqlite: SqliteDb): string {
  return JSON.stringify(sqlite.prepare("SELECT * FROM cf_connections WHERE id = 'cfc'").get());
}
function setTokenClient(sqlite: SqliteDb, value: string | null): void {
  sqlite.prepare("UPDATE cf_connections SET token_client = ? WHERE id = 'cfc'").run(value);
}

test("MCP rotation writes cf_connections only; it never touches connections.refresh_token", async () => {
  const { env, sqlite } = await setup(true);
  setTokenClient(sqlite, "mcp");
  await addSession(sqlite, "cookie-1", "D0", true);
  const restore = stubTokenEndpoint("R0", "R1", "mcp-id");
  const mcp = await refreshCfConnection(env, "cfc");
  restore();
  assertEqual("accessToken" in mcp ? mcp.accessToken : "", "access-for-R1", "mcp access token");
  assertEqual(await stored(sqlite), "R1", "cf_connections holds the MCP rotation");
  assertEqual(await sessionToken(sqlite), "D0", "linked session token untouched");
  assertEqual((sqlite.prepare("SELECT token_client AS c FROM cf_connections").get() as { c: string }).c, "mcp", "token_client mcp");
});

test("dashboard rotation writes connections only; cf_connections stays byte-identical", async () => {
  const { env, sqlite } = await setup(true);
  setTokenClient(sqlite, "mcp");
  const request = await addSession(sqlite, "cookie-2", "D0", true);
  const before = cfRow(sqlite);
  const restore = stubTokenEndpoint("D0", "D1", "dash-id");
  const grant = await openGrant(request, env);
  restore();
  assertEqual(grant instanceof Response, false, "grant opened");
  assertEqual(await sessionToken(sqlite), "D1", "session token rotated");
  assertEqual(cfRow(sqlite), before, "cf_connections untouched");
});

test("'none' and 'dashboard' rows give no_agent_token with zero fetches; NULL still refreshes", async () => {
  for (const client of ["none", "dashboard"]) {
    const { env, sqlite } = await setup(true);
    setTokenClient(sqlite, client);
    let fetches = 0;
    const real = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetches++;
      return Response.json({});
    }) as unknown as typeof fetch;
    const logs: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]) => void logs.push(args.join(" "));
    try {
      const result = await refreshCfConnection(env, "cfc");
      assertEqual("error" in result ? result.error : "", "no_agent_token", `${client}: error`);
    } finally {
      globalThis.fetch = real;
      console.log = realLog;
    }
    assertEqual(fetches, 0, `${client}: no fetch`);
    assertEqual(logs.includes("cf_connection_no_agent_token"), true, `${client}: logged`);
  }
  const { env, sqlite } = await setup(true);
  const restore = stubTokenEndpoint("R0", "R1", "mcp-id");
  const result = await refreshCfConnection(env, "cfc");
  restore();
  assertEqual("error" in result, false, "NULL token_client still tried with the MCP client");
  assertEqual(await stored(sqlite), "R1", "NULL row rotated");
});

test("agentReconnectNeeded: 'none' with a Project, not without, not for 'mcp', and revoked with a Project", async () => {
  const { sqlite, env } = await setup(true);
  const addProject = () =>
    sqlite
      .prepare("INSERT INTO projects (id, org_id, connection_id, name, mode, created_by_account_id, created_at, updated_at) VALUES ('p', 'o', 'cfc', 'proj', 'production', 'acct', ?, ?)")
      .run(NOW, NOW);
  sqlite.exec(`INSERT INTO organizations (id, name, created_at) VALUES ('o', 'o', '${NOW}')`);
  setTokenClient(sqlite, "none");
  assertEqual(await agentReconnectNeeded(env.DB, "cfc"), false, "none, no project");
  addProject();
  assertEqual(await agentReconnectNeeded(env.DB, "cfc"), true, "none, project");
  setTokenClient(sqlite, "mcp");
  assertEqual(await agentReconnectNeeded(env.DB, "cfc"), false, "mcp");
  sqlite.prepare("UPDATE cf_connections SET revoked_at = ? WHERE id = 'cfc'").run(NOW);
  assertEqual(await agentReconnectNeeded(env.DB, "cfc"), true, "mcp revoked, project");
});

test("unlinked dashboard session leaves cf_connections alone", async () => {
  const { env, sqlite } = await setup(true);
  const request = await addSession(sqlite, "cookie-u", "RU", false);
  const restore = stubTokenEndpoint("RU", "RU2", "dash-id");
  await openGrant(request, env);
  restore();
  assertEqual(await stored(sqlite), "R0", "cf_connections untouched");
  assertEqual(await sessionToken(sqlite), "RU2", "session token rotated");
});

test("missing TOKEN_ENCRYPTION_KEY: dashboard updates connections only and does not throw; MCP path reports not_configured", async () => {
  const { env, sqlite } = await setup(false);
  const request = await addSession(sqlite, "cookie-k", "R0", true);
  const restore = stubTokenEndpoint("R0", "R1", "dash-id");
  const grant = await openGrant(request, env);
  restore();
  assertEqual(grant instanceof Response, false, "dashboard still works");
  assertEqual(await sessionToken(sqlite), "R1", "session token rotated");
  assertEqual(await stored(sqlite), "R0", "cf_connections unchanged");
  const mcp = await refreshCfConnection(env, "cfc");
  assertEqual("error" in mcp ? mcp.error : "", "not_configured", "mcp path without key");
});

function stubResponse(payload: Record<string, unknown>): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => Response.json(payload)) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

test("refresh returns expires_in from Cloudflare, null when absent or not positive", async () => {
  const { env } = await setup(true);
  for (const [payload, expected] of [
    [{ access_token: "a", expires_in: 3600 }, 3600],
    [{ access_token: "a" }, null],
    [{ access_token: "a", expires_in: 0 }, null],
    [{ access_token: "a", expires_in: "3600" }, null],
  ] as [Record<string, unknown>, number | null][]) {
    const restore = stubResponse(payload);
    const result = await refreshCfConnection(env, "cfc");
    restore();
    assertEqual("expiresIn" in result ? result.expiresIn : "error", expected, `expiresIn for ${JSON.stringify(payload)}`);
  }
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("connection-tokens tests passed");
