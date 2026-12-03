// Task 0.1 / 0.2 server tests: migration 0019, /connect/status agent_reconnect, the sign-in race, and dashboard sessions
// never touching cf_connections.
import { handleConnect } from "./connect.ts";
import type { Env } from "./env.ts";
import { cfTokenFor, resetCfTokenCache } from "./mcp/cf-token.ts";
import { createFakeD1, type SqliteDb } from "./mcp/fake-d1.ts";
import { openForSession, sealForSession, SEAL_REFRESH_TOKEN } from "./session-crypto.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Loaded dynamically because the Worker tsconfig has no Node types (same as mcp/fake-d1.ts).
const nodeFs = "node:fs";
const { readFileSync } = (await import(nodeFs)) as { readFileSync(path: string, encoding: string): string };
const migration0019 = new URL("../../../packages/core/migrations/cloud/0019_scrub_dashboard_tokens.sql", (import.meta as unknown as { url: string }).url).pathname;

const NOW = new Date().toISOString();
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));
const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => void cases.push([name, fn]);

function seedConnection(sqlite: SqliteDb, id: string, tokenClient: string | null, extra: { enc?: string; scopes?: string } = {}): void {
  sqlite.exec(`INSERT OR IGNORE INTO accounts (id, email, created_at) VALUES ('own', 'own@x.com', '${NOW}')`);
  sqlite.exec(`INSERT OR IGNORE INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org', 'org', '${NOW}', 'own')`);
  sqlite
    .prepare("INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, token_client, scopes, created_at, updated_at) VALUES (?, 'own', ?, ?, ?, ?, ?, ?, ?)")
    .run(id, `u-${id}`, `a-${id}`, extra.enc ?? "enc", tokenClient, extra.scopes ?? "s", NOW, NOW);
}
function seedProject(sqlite: SqliteDb, id: string, connectionId: string): void {
  sqlite
    .prepare("INSERT INTO projects (id, org_id, connection_id, name, mode, created_by_account_id, created_at, updated_at) VALUES (?, 'org', ?, ?, 'production', 'own', ?, ?)")
    .run(id, connectionId, id, NOW, NOW);
}
async function seedSession(sqlite: SqliteDb, cookie: string, refreshToken: string | null, linked: string | null): Promise<void> {
  sqlite
    .prepare("INSERT INTO connections (id, account_id, refresh_token, script_name, user_email, cf_connection_id, created_at, updated_at) VALUES (?, 'cfa', ?, 'w', 'a@x.com', ?, ?, ?)")
    .run(await sha256Hex(cookie), refreshToken === null ? null : await sealForSession(cookie, SEAL_REFRESH_TOKEN, refreshToken), linked, NOW, NOW);
}
const dump = (sqlite: SqliteDb) => JSON.stringify(sqlite.prepare("SELECT * FROM cf_connections ORDER BY id").all());

test("migration 0019 changes only 'dashboard' rows", async () => {
  const { sqlite } = createFakeD1();
  seedConnection(sqlite, "mcp", "mcp", { enc: "mcp-enc", scopes: "ms" });
  seedConnection(sqlite, "dash", "dashboard", { enc: "dash-enc", scopes: "ds" });
  seedConnection(sqlite, "legacy", null, { enc: "legacy-enc", scopes: "ls" });
  seedConnection(sqlite, "nothing", "none", { enc: "", scopes: "" });
  const before = JSON.parse(dump(sqlite)) as Record<string, unknown>[];
  const sql = readFileSync(migration0019, "utf8");
  sqlite.exec(sql);
  const after = JSON.parse(dump(sqlite)) as Record<string, unknown>[];
  for (let i = 0; i < before.length; i++) {
    const id = before[i]!.id as string;
    if (id === "dash") assertEqual([after[i]!.refresh_token_enc, after[i]!.token_client, after[i]!.scopes], ["", "none", ""], "dashboard row scrubbed");
    else assertEqual(after[i], before[i], `${id} row untouched`);
  }
  assertEqual({ ...after.find((row) => row.id === "dash"), refresh_token_enc: 0, token_client: 0, scopes: 0 }, { ...before.find((row) => row.id === "dash"), refresh_token_enc: 0, token_client: 0, scopes: 0 }, "dashboard row: other columns (incl. updated_at) unchanged");
});

async function statusFor(env: Env, cookie: string): Promise<{ status: string; linked?: boolean; agent_reconnect?: boolean }> {
  const url = new URL("https://cloud.example.com/cloud/v1/connect/status");
  return (await (await handleConnect(new Request(url, { headers: { cookie: `fp_connect=${cookie}` } }), url.pathname, env, {})).json()) as never;
}

test("/connect/status agent_reconnect: true for 'none' with a Project, false without a Project, false for 'mcp'", async () => {
  const { db, sqlite } = createFakeD1();
  const env = { DB: db, OAUTH_CLIENT_ID: "id", OAUTH_CLIENT_SECRET: "secret" } as Env;
  seedConnection(sqlite, "none-p", "none");
  seedConnection(sqlite, "none-empty", "none");
  seedConnection(sqlite, "mcp-p", "mcp");
  seedProject(sqlite, "p1", "none-p");
  seedProject(sqlite, "p2", "mcp-p");
  for (const name of ["none-p", "none-empty", "mcp-p"]) await seedSession(sqlite, name, "rt", name);
  assertEqual((await statusFor(env, "none-p")).agent_reconnect, true, "none with project");
  assertEqual((await statusFor(env, "none-empty")).agent_reconnect, false, "none without project");
  assertEqual((await statusFor(env, "mcp-p")).agent_reconnect, false, "mcp");
  sqlite.exec(`UPDATE cf_connections SET revoked_at = '${NOW}' WHERE id = 'mcp-p'`);
  assertEqual((await statusFor(env, "mcp-p")).agent_reconnect, true, "revoked with project");
  await seedSession(sqlite, "unlinked", "rt", null);
  assertEqual((await statusFor(env, "unlinked")).agent_reconnect, false, "unlinked session");
});

test("cfTokenFor on a 'none' row: Reconnect required, log cf_connection_no_agent_token, zero fetches", async () => {
  resetCfTokenCache();
  const { db, sqlite } = createFakeD1();
  const env = { DB: db, TOKEN_ENCRYPTION_KEY: KEY, MCP_OAUTH_CLIENT_ID: "m", MCP_OAUTH_CLIENT_SECRET: "s", MCP_OAUTH_REDIRECT_URI: "https://x/cb" } as Env;
  seedConnection(sqlite, "c", "none", { enc: "", scopes: "" });
  const real = { fetch: globalThis.fetch, log: console.log };
  let fetches = 0;
  const logs: string[] = [];
  globalThis.fetch = (async () => void fetches++) as unknown as typeof fetch;
  console.log = (...args: unknown[]) => void logs.push(args.join(" "));
  try {
    const outcome = await cfTokenFor(env, { accountId: "own", orgId: "org", connectionId: "t", clientId: "c" }, { connection_id: "c" });
    assertEqual(outcome, { ok: false, kind: "reconnect", message: "Reconnect required: sign in with Cloudflare again" }, "outcome");
  } finally {
    globalThis.fetch = real.fetch;
    console.log = real.log;
  }
  assertEqual(fetches, 0, "no fetch");
  assertEqual(logs.includes("cf_connection_no_agent_token"), true, "logged");
});

/** Cloudflare fake for the dashboard callback; `gate` holds the second /user read (the linking one) until released. */
function callbackWorld(options: { failLink?: boolean } = {}) {
  const { db, sqlite } = createFakeD1();
  const env = { DB: db, OAUTH_CLIENT_ID: "dash-id", OAUTH_CLIENT_SECRET: "dash-secret", DASHBOARD_ORIGIN: "http://localhost:5173" } as Env;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let userReads = 0;
  let linkReached!: () => void;
  const linkStarted = new Promise<void>((resolve) => (linkReached = resolve));
  const cloudflare = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://dash.cloudflare.com/oauth2/token") return Response.json({ access_token: "acc", refresh_token: "D1", scope: "s" });
    const path = url.replace("https://api.cloudflare.com/client/v4", "");
    if (path === "/user") {
      userReads++;
      if (userReads === 2) {
        linkReached();
        await gate;
        if (options.failLink) return new Response("{}", { status: 500 });
      }
      return Response.json({ result: { id: "cf-user", email: "ada@example.com" } });
    }
    if (path === "/accounts") return Response.json({ result: [{ id: "cfa-a", name: "Alpha" }] });
    if (path.startsWith("/accounts/cfa-a/workers/scripts")) return Response.json({ result: [] });
    if (path.startsWith("/zones")) return Response.json({ result: [] });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const start = async () => {
    const login = await handleConnect(new Request("https://cloud.example.com/cloud/v1/connect/login"), "/cloud/v1/connect/login", env, {});
    const cookie = /fp_connect=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")![1]!;
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    const url = `https://cloud.example.com/cloud/v1/connect/callback?${new URLSearchParams({ code: "c", state })}`;
    return { cookie, callback: () => handleConnect(new Request(url, { headers: { cookie: `fp_connect=${cookie}` } }), "/cloud/v1/connect/callback", env, {}) };
  };
  return { env, sqlite, cloudflare, start, release, linkStarted };
}

test("a status call mid-callback is pending; after the callback the session has both columns", async () => {
  const w = callbackWorld();
  const real = globalThis.fetch;
  globalThis.fetch = w.cloudflare;
  try {
    const { cookie, callback } = await w.start();
    const running = callback();
    await w.linkStarted;
    assertEqual((await statusFor(w.env, cookie)).status, "pending", "mid-callback");
    w.release();
    assertEqual((await running).status, 302, "callback done");
    const row = w.sqlite.prepare("SELECT refresh_token, cf_connection_id FROM connections").get() as { refresh_token: string; cf_connection_id: string | null };
    assertEqual([await openForSession(cookie, SEAL_REFRESH_TOKEN, row.refresh_token), typeof row.cf_connection_id], ["D1", "string"], "both columns set together");
    assertEqual(row.refresh_token.includes("D1"), false, "token sealed at rest");
    assertEqual(await statusFor(w.env, cookie), { ...(await statusFor(w.env, cookie)), status: "connected", linked: true }, "connected and linked");
  } finally {
    globalThis.fetch = real;
  }
});

test("a failed link leaves the session connected with linked: false", async () => {
  const w = callbackWorld({ failLink: true });
  const real = globalThis.fetch;
  const realError = console.error;
  console.error = () => {};
  globalThis.fetch = w.cloudflare;
  try {
    const { cookie, callback } = await w.start();
    const running = callback();
    await w.linkStarted;
    w.release();
    await running;
    const status = await statusFor(w.env, cookie);
    assertEqual([status.status, status.linked], ["connected", false], "unlinked path");
    assertEqual((w.sqlite.prepare("SELECT cf_connection_id AS c FROM connections").get() as { c: string | null }).c, null, "cf_connection_id NULL");
  } finally {
    globalThis.fetch = real;
    console.error = realError;
  }
});

test("dashboard disconnect and a dashboard invalid_grant leave cf_connections byte-identical", async () => {
  const { db, sqlite } = createFakeD1();
  const env = { DB: db, TOKEN_ENCRYPTION_KEY: KEY, OAUTH_CLIENT_ID: "dash-id", OAUTH_CLIENT_SECRET: "dash-secret" } as Env;
  seedConnection(sqlite, "c", "mcp", { enc: "mcp-enc" });
  seedProject(sqlite, "p", "c");
  await seedSession(sqlite, "to-disconnect", "D1", "c");
  await seedSession(sqlite, "to-expire", "D9", "c");
  const before = dump(sqlite);

  const url = new URL("https://cloud.example.com/cloud/v1/connect/disconnect");
  await handleConnect(new Request(url, { method: "POST", headers: { cookie: "fp_connect=to-disconnect" } }), url.pathname, env, {});
  assertEqual((sqlite.prepare("SELECT count(*) AS n FROM connections").get() as { n: number }).n, 1, "session deleted");
  assertEqual(dump(sqlite), before, "after disconnect");

  const real = { fetch: globalThis.fetch, error: console.error };
  globalThis.fetch = (async () => Response.json({ error: "invalid_grant" }, { status: 400 })) as unknown as typeof fetch;
  console.error = () => {};
  try {
    const workers = new URL("https://cloud.example.com/cloud/v1/connect/workers");
    const response = await handleConnect(new Request(workers, { headers: { cookie: "fp_connect=to-expire" } }), workers.pathname, env, {});
    assertEqual(response.status, 401, "invalid_grant gives 401");
  } finally {
    globalThis.fetch = real.fetch;
    console.error = real.error;
  }
  assertEqual((sqlite.prepare("SELECT count(*) AS n FROM connections").get() as { n: number }).n, 0, "session deleted on invalid_grant");
  assertEqual(dump(sqlite), before, "after invalid_grant");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("connect 6a task 0 tests passed");
