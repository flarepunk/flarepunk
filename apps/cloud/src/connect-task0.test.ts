import { handleConnect, linkCfConnection } from "./connect.ts";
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

const cases: [string, () => Promise<void>][] = [];

cases.push(["linking works with no TOKEN_ENCRYPTION_KEY and no MCP_OAUTH_* set, logs nothing, stores no token", async () => {
  const { db, sqlite } = createFakeD1();
  const env = { DB: db } as Env;
  const logged: string[] = [];
  const real = { error: console.error, log: console.log, fetch: globalThis.fetch };
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
  console.log = (...args: unknown[]) => void logged.push(args.join(" "));
  globalThis.fetch = (async (url: string) => {
    if (String(url).endsWith("/user")) return Response.json({ result: { id: "u1", email: "ada@example.com" } });
    if (String(url).endsWith("/accounts")) return Response.json({ result: [{ id: "acct", name: "Alpha" }] });
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;
  let id: string | null;
  try {
    id = await linkCfConnection(env, { accessToken: "a", refreshToken: "r", scopes: "" }, "acct");
  } finally {
    Object.assign(console, { error: real.error, log: real.log });
    globalThis.fetch = real.fetch;
  }
  assertEqual(typeof id, "string", "returns the connection id");
  // Without TOKEN_ENCRYPTION_KEY project fields stay plaintext (local dev); that is logged once and is the only line.
  assertEqual(logged.filter((line) => line !== "project_fields_unsealed token_encryption_key_missing"), [], "no skip log");
  const row = sqlite.prepare("SELECT refresh_token_enc AS e, token_client AS c, scopes AS s FROM cf_connections WHERE id = ?").get(id) as { e: string; c: string; s: string };
  assertEqual([row.e, row.c, row.s], ["", "none", ""], "identity only");
}]);

cases.push(["status reports linked from the session's cf_connection_id", async () => {
  const { db, sqlite } = createFakeD1();
  const now = new Date().toISOString();
  sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('own', 'own@x.com', '${now}')`);
  sqlite.exec(
    `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, created_at, updated_at)
     VALUES ('conn-1', 'own', 'u', 'acct', 'enc', 's', '${now}', '${now}')`,
  );
  const insert = async (cookie: string, linked: string | null) =>
    sqlite
      .prepare("INSERT INTO connections (id, account_id, refresh_token, script_name, user_email, cf_connection_id, created_at, updated_at) VALUES (?, 'acct', ?, 'w', 'a@x.com', ?, ?, ?)")
      .run(await sha256Hex(cookie), await sealForSession(cookie, SEAL_REFRESH_TOKEN, "rt"), linked, now, now);
  await insert("linked-cookie", "conn-1");
  await insert("unlinked-cookie", null);
  const env = { DB: db, OAUTH_CLIENT_ID: "id", OAUTH_CLIENT_SECRET: "secret" } as Env;
  const status = async (cookie: string) => {
    const url = new URL("https://cloud.example.com/cloud/v1/connect/status");
    const response = await handleConnect(new Request(url, { headers: { cookie: `fp_connect=${cookie}` } }), url.pathname, env, {});
    return (await response.json()) as { status: string; linked?: boolean };
  };
  const linked = await status("linked-cookie");
  assertEqual([linked.status, linked.linked], ["connected", true], "linked");
  assertEqual((await status("unlinked-cookie")).linked, false, "unlinked");
}]);

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("connect task 0 tests passed");
