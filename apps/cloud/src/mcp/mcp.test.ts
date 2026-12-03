import type { Env } from "../env.ts";
import { createFakeD1 } from "./fake-d1.ts";
import { handleMcp } from "./mcp.ts";

const cases: [string, () => Promise<void>][] = [];
function test(name: string, fn: () => Promise<void>): void {
  cases.push([name, fn]);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const NOW = "2026-01-01T00:00:00.000Z";
const CAP = 5 * 1024 * 1024;

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function setup(): Promise<Env> {
  const { db, sqlite } = createFakeD1();
  sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('acct', 'a@x.com', '${NOW}')`);
  sqlite.exec(`INSERT INTO organizations (id, name, created_at) VALUES ('org', 'org', '${NOW}')`);
  sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org', 'acct', 'owner', '${NOW}')`);
  sqlite.exec(
    `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, scopes, created_at, updated_at)
     VALUES ('conn', 'acct', 'u', 'cfa', 'A', 'enc', 's', '${NOW}', '${NOW}')`,
  );
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, client_id, account_id, org_id, connection_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(await sha256Hex("tok"), "client-1", "acct", "org", "conn", "2999-01-01T00:00:00.000Z", NOW);
  return { DB: db } as Env;
}

/** A tools/list request padded with whitespace to exactly `size` bytes. */
function paddedBody(size: number): string {
  const json = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  return json + " ".repeat(size - json.length);
}

function post(env: Env, body: string, token: string | null, declareLength = false): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (declareLength) headers["content-length"] = String(body.length);
  return handleMcp(new Request("https://mcp.example.com/mcp", { method: "POST", headers, body }), env);
}

test("a body over 5 MB gets 413 and a JSON-RPC error", async () => {
  const env = await setup();
  const response = await post(env, paddedBody(CAP + 1), "tok");
  assertEqual(response.status, 413, "status");
  const json = (await response.json()) as { jsonrpc: string; id: null; error: { code: number; message: string } };
  assertEqual(JSON.stringify(json), JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } }), "body");
});

test("a streamed body over the cap is rejected without a content-length", async () => {
  const env = await setup();
  const chunk = new Uint8Array(1024 * 1024).fill(32);
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent++ < 8) controller.enqueue(chunk);
      else controller.close();
    },
  });
  const request = new Request("https://mcp.example.com/mcp", {
    method: "POST",
    headers: { authorization: "Bearer tok" },
    body: stream,
    duplex: "half",
  } as RequestInit);
  assertEqual((await handleMcp(request, env)).status, 413, "status");
});

test("a body at exactly the cap reaches tools/list", async () => {
  const env = await setup();
  const response = await post(env, paddedBody(CAP), "tok", true);
  assertEqual(response.status, 200, "status");
  const json = (await response.json()) as { result: { tools: unknown[] } };
  assertEqual(Array.isArray(json.result.tools), true, "tools listed");
});

test("an unauthenticated oversized request still gets 401", async () => {
  const env = await setup();
  assertEqual((await post(env, paddedBody(CAP + 1), null)).status, 401, "no token");
  assertEqual((await post(env, paddedBody(CAP + 1), "wrong")).status, 401, "bad token");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("mcp tests passed");
