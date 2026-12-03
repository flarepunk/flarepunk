import { handleConnect } from "./connect.ts";
import type { Env } from "./env.ts";
import { createFakeD1 } from "./mcp/fake-d1.ts";
import { sealForSession, SEAL_REFRESH_TOKEN } from "./session-crypto.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const NOW = new Date().toISOString();
const ORIGIN = "http://localhost:5173";

async function setup() {
  const { db, sqlite } = createFakeD1();
  for (const [org, acct, conn] of [["org-a", "acct-a", "conn-a"], ["org-b", "acct-b", "conn-b"]] as const) {
    sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('${acct}', '${acct}@x.com', '${NOW}')`);
    sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('${org}', '${org}', '${NOW}', '${acct}')`);
    sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('${org}', '${acct}', 'owner', '${NOW}')`);
    sqlite.exec(
      `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, created_at, updated_at)
       VALUES ('${conn}', '${acct}', 'u-${acct}', 'cfa-${conn}', 'enc', 's', '${NOW}', '${NOW}')`,
    );
  }
  const insert = async (cookie: string, linked: string | null, at = NOW) =>
    sqlite
      .prepare("INSERT INTO connections (id, account_id, refresh_token, cf_connection_id, created_at, updated_at) VALUES (?, 'cfa-conn-a', ?, ?, ?, ?)")
      .run(await sha256Hex(cookie), await sealForSession(cookie, SEAL_REFRESH_TOKEN, "rt"), linked, at, at);
  await insert("ok", "conn-a");
  await insert("unlinked", null);
  await insert("expired", "conn-a", "2000-01-01T00:00:00.000Z");
  await insert("revoked", "conn-b");
  sqlite.exec(`UPDATE cf_connections SET revoked_at = '${NOW}' WHERE id = 'conn-b'`);
  const forwarded: { name: string; headers: Headers; url: string }[] = [];
  const env = {
    DB: db,
    OAUTH_CLIENT_ID: "id",
    OAUTH_CLIENT_SECRET: "secret",
    PROJECT_LIVE: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        fetch: async (request: Request) => {
          forwarded.push({ name, headers: request.headers, url: request.url });
          return Response.json({ forwarded: true });
        },
      }),
    },
  } as unknown as Env;
  const get = (path: string, init: { cookie?: string | null; origin?: string | null; upgrade?: boolean } = {}) => {
    const headers: Record<string, string> = {};
    const cookie = init.cookie === undefined ? "ok" : init.cookie;
    if (cookie) headers.cookie = `fp_connect=${cookie}`;
    const origin = init.origin === undefined ? ORIGIN : init.origin;
    if (origin) headers.origin = origin;
    if (init.upgrade !== false) headers.upgrade = "websocket";
    const url = new URL(`https://cloud.example.com${path}`);
    return handleConnect(new Request(url, { headers }), url.pathname, env, {});
  };
  return { env, sqlite, forwarded, get };
}

const cases: [string, () => Promise<void>][] = [];
cases.push(["a foreign or missing Origin gives 403", async () => {
  const w = await setup();
  assertEqual((await w.get("/cloud/v1/connect/live", { origin: "https://evil.example" })).status, 403, "foreign");
  assertEqual((await w.get("/cloud/v1/connect/live", { origin: null })).status, 403, "missing");
  assertEqual(w.forwarded.length, 0, "not forwarded");
}]);
cases.push(["no Upgrade header gives 426", async () => {
  const w = await setup();
  assertEqual((await w.get("/cloud/v1/connect/live", { upgrade: false })).status, 426, "status");
}]);
cases.push(["no, unknown, expired, unlinked and revoked sessions give 401 before the upgrade", async () => {
  const w = await setup();
  for (const cookie of [null, "nope", "expired", "unlinked", "revoked"]) {
    assertEqual((await w.get("/cloud/v1/connect/live", { cookie })).status, 401, `cookie ${cookie}`);
  }
  assertEqual(w.forwarded.length, 0, "never forwarded");
}]);
cases.push(["a valid session forwards to the org's DO; org_id parameters are ignored; cookie is not forwarded; updated_at untouched; no Cloudflare fetch", async () => {
  const w = await setup();
  const real = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("unexpected Cloudflare call");
  }) as typeof fetch;
  try {
    const response = await w.get("/cloud/v1/connect/live?since=7&org_id=org-b&org=org-b");
    assertEqual(response.status, 200, "forwarded response passes through");
  } finally {
    globalThis.fetch = real;
  }
  assertEqual(w.forwarded.length, 1, "forwarded once");
  const call = w.forwarded[0]!;
  assertEqual(call.name, "org-a", "DO named by the derived org");
  assertEqual([call.headers.get("x-fp-live-org"), call.headers.get("x-fp-live-connection"), call.headers.has("cookie")], ["org-a", "conn-a", false], "internal headers");
  assertEqual(new URL(call.url).searchParams.get("since"), "7", "since forwarded");
  const row = w.sqlite.prepare("SELECT updated_at FROM connections WHERE id = ?").get(await sha256Hex("ok")) as { updated_at: string };
  assertEqual(row.updated_at, NOW, "updated_at untouched");
}]);
cases.push(["client-supplied internal headers are overwritten", async () => {
  const w = await setup();
  const url = new URL("https://cloud.example.com/cloud/v1/connect/live");
  await handleConnect(
    new Request(url, { headers: { cookie: "fp_connect=ok", origin: ORIGIN, upgrade: "websocket", "x-fp-live-org": "org-b", "x-fp-live-session": "forged", "x-fp-live-connection": "conn-b" } }),
    url.pathname,
    w.env,
    {},
  );
  const call = w.forwarded[0]!;
  assertEqual([call.name, call.headers.get("x-fp-live-org"), call.headers.get("x-fp-live-connection")], ["org-a", "org-a", "conn-a"], "overwritten");
  assertEqual(call.headers.get("x-fp-live-session") === "forged", false, "session header not client-chosen");
}]);

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("connect live tests passed");
