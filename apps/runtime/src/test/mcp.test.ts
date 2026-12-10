// The runtime's MCP endpoint: the front door it trusts for issuer metadata, the connect-level tools, and the sealed
// activity row every tool call leaves behind. Fake Cloudflare for the D1 query; real SQL through the runtime migrations.
import assert from "node:assert/strict";
import { test } from "node:test";
import { F, openField } from "../connect/fields.ts";
import { GRAPH_VERSION, writeInfraDocument, type InfraDocument } from "../connect/infra-cache.ts";
import { base64url, randomToken, sha256 } from "../crypto.ts";
import type { Env } from "../env.ts";
import { sealGrantTokens } from "../grant.ts";
import worker from "../index.ts";
import { createFakeKv, createRuntimeD1 } from "./fake-d1.ts";

const ORIGIN = "https://app.example.com";
const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";
const FRONT_DOOR = "https://flarepunk-mcp.example.workers.dev";
const INSTALLATION = "installation-1";
const FIELD_KEY = base64url(new Uint8Array(32).fill(9));
const SUBJECT = "cf:user-1";

type Harness = { env: Env; sqlite: ReturnType<typeof createRuntimeD1>["sqlite"]; bearer: string };

async function harness(options: { scriptName?: string } = {}): Promise<Harness> {
  const { db, sqlite } = createRuntimeD1();
  const now = new Date().toISOString();
  const accessExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const sealed = await sealGrantTokens(FIELD_KEY, { refreshToken: "refresh-1", accessToken: "access-1", accessExpiresAt });
  sqlite
    .prepare(
      "INSERT INTO grant (id, cf_user_id, account_id, scopes, refresh_token_enc, access_token_enc, access_expires_at, updated_at) VALUES (1, 'user-1', 'account-1', 'd1.read', ?, ?, ?, ?)",
    )
    .run(sealed.refreshTokenEnc, sealed.accessTokenEnc, accessExpiresAt, now);
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES (?, 'owner', ?)").run(SUBJECT, now);
  const bearer = randomToken();
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(await sha256(bearer), SUBJECT, accessExpiresAt, now);
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('installation_id', ?)").run(INSTALLATION);
  if (options.scriptName) sqlite.prepare("INSERT INTO settings (key, value) VALUES ('selected_script', ?)").run(options.scriptName);
  const env = {
    DB: db,
    CACHE: createFakeKv().kv,
    FIELD_KEY,
    INSTALLATION_ID: INSTALLATION,
    DASHBOARD_ORIGINS: ORIGIN,
    RUNTIME_VERSION: "1.2.3",
  } as Env;
  return { env, sqlite, bearer };
}

/** A request as the MCP Worker forwards it: both front-door headers, and the runtime's own public URL as the target. */
function forwarded(h: Harness, path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("x-flarepunk-installation", INSTALLATION);
  headers.set("x-flarepunk-front-door", FRONT_DOOR);
  return new Request(`${RUNTIME_URL}${path}`, { ...init, headers });
}

function rpc(h: Harness, body: unknown): Promise<Response> {
  return worker.fetch(
    forwarded(h, "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${h.bearer}` },
      body: JSON.stringify(body),
    }),
    h.env,
  );
}

async function callTool(h: Harness, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const response = await rpc(h, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { result: { content: { text: string }[]; isError?: boolean } };
  return { text: body.result.content[0]!.text, isError: Boolean(body.result.isError) };
}

const document: InfraDocument = {
  graphVersion: GRAPH_VERSION,
  partial: false,
  primary: "shop-web",
  previewOnly: false,
  modifiedOn: null,
  version: null,
  deployedOn: null,
  urls: [],
  routes: [],
  workers: [
    {
      script: "shop-web",
      bindings: [{ type: "d1", variable: "DB", resourceName: "shop-db", resourceId: "db-1" }],
      crons: [],
      handlers: null,
      settings: { compatibilityDate: null, compatibilityFlags: [], smartPlacement: null, cpuMs: null, rateLimits: [] },
      health: "unknown",
      healthDetail: "",
    },
  ],
  database: null,
  databases: [],
};

test("the front-door issuer is advertised only to a request that proves the installation id", async () => {
  const h = await harness();
  const trusted = await worker.fetch(forwarded(h, "/.well-known/oauth-authorization-server"), h.env);
  const trustedBody = (await trusted.json()) as { issuer: string; authorization_endpoint: string };
  assert.equal(trustedBody.issuer, FRONT_DOOR, "the client registered against the MCP Worker's URL");
  assert.equal(trustedBody.authorization_endpoint, `${FRONT_DOOR}/oauth/authorize`);

  const resource = await worker.fetch(forwarded(h, "/.well-known/oauth-protected-resource"), h.env);
  assert.deepEqual(await resource.json(), {
    resource: `${FRONT_DOOR}/mcp`,
    authorization_servers: [FRONT_DOOR],
    bearer_methods_supported: ["header"],
  });
});

test("a front door claimed from the public internet is ignored", async () => {
  const h = await harness();
  const spoofed = new Request(`${RUNTIME_URL}/.well-known/oauth-authorization-server`, {
    headers: { "x-flarepunk-front-door": "https://evil.example.net" },
  });
  const body = (await (await worker.fetch(spoofed, h.env)).json()) as { issuer: string };
  assert.equal(body.issuer, RUNTIME_URL, "no installation header, so no front door");

  const wrongId = new Request(`${RUNTIME_URL}/.well-known/oauth-authorization-server`, {
    headers: { "x-flarepunk-front-door": "https://evil.example.net", "x-flarepunk-installation": "not-this-installation" },
  });
  const wrongBody = (await (await worker.fetch(wrongId, h.env)).json()) as { issuer: string };
  assert.equal(wrongBody.issuer, RUNTIME_URL, "a guessed installation id is not the shared value");
});

test("a 401 on /mcp points the client at the front door's metadata", async () => {
  const h = await harness();
  const response = await worker.fetch(forwarded(h, "/mcp", { method: "POST", body: "{}" }), h.env);
  assert.equal(response.status, 401);
  assert.equal(
    response.headers.get("www-authenticate"),
    `Bearer resource_metadata="${FRONT_DOOR}/.well-known/oauth-protected-resource"`,
  );
});

test("tools/list carries the /v1 operation tools plus the connect-level tools, with no duplicate name", async () => {
  const h = await harness();
  const body = (await (await rpc(h, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as { result: { tools: { name: string }[] } };
  const names = body.result.tools.map((tool) => tool.name);
  for (const name of ["projects.list", "activity.list", "architecture.get", "database.query"]) {
    assert.equal(names.filter((item) => item === name).length, 1, name);
  }
});

test("activity.list returns the feed page shape and decrypts the summary", async () => {
  const h = await harness();
  h.sqlite
    .prepare(
      "INSERT INTO activity (id, seq, project_id, actor_kind, actor_account_id, actor_client_id, actor_label, event, tool, summary, payload, created_at) VALUES ('a1', 1, NULL, 'user', NULL, NULL, NULL, 'ui.project.create', NULL, ?, NULL, ?)",
    )
    .run((await seal(h.env, F.activitySummary, "Created Alpha")) ?? "", new Date().toISOString());

  const { text, isError } = await callTool(h, "activity.list", { limit: 10 });
  assert.equal(isError, false);
  const page = JSON.parse(text) as { events: { seq: number; summary: string }[]; next_since: number; latest_seq: number; has_more: boolean };
  assert.equal(page.latest_seq, 1);
  assert.deepEqual(
    page.events.map((event) => [event.seq, event.summary]),
    [[1, "Created Alpha"]],
  );
  assert.equal(page.next_since, 1);
  assert.equal(page.has_more, false);

  // The call above wrote its own row after answering, so paging forward from seq 1 finds it.
  const since = JSON.parse((await callTool(h, "activity.list", { since: 1 })).text) as {
    events: { seq: number; summary: string }[];
    next_since: number;
  };
  assert.deepEqual(
    since.events.map((event) => [event.seq, event.summary]),
    [[2, "Called activity.list over MCP"]],
  );
  assert.equal(since.next_since, 2);
});

test("architecture.get reads the scanned map for the selected Worker", async () => {
  const h = await harness({ scriptName: "shop-web" });
  await writeInfraDocument(h.env, "account-1", "shop-web", document);
  const { text, isError } = await callTool(h, "architecture.get");
  assert.equal(isError, false);
  const map = JSON.parse(text) as InfraDocument & { fetchedAt: string | null; mapStale: boolean };
  assert.equal(map.primary, "shop-web");
  assert.deepEqual(map.workers.map((item) => item.script), ["shop-web"]);
  assert.equal(typeof map.fetchedAt, "string");
  assert.equal(map.mapStale, false);
});

test("architecture.get asks for a Worker to be selected first", async () => {
  const h = await harness();
  const { text, isError } = await callTool(h, "architecture.get");
  assert.equal(isError, true);
  assert.equal(text, "worker_not_selected");
});

test("database.query runs a SELECT through the D1 API and caps the rows at 100", async () => {
  const h = await harness({ scriptName: "shop-web" });
  await writeInfraDocument(h.env, "account-1", "shop-web", document);
  const calls: { url: string; body: unknown }[] = [];
  const rows = Array.from({ length: 150 }, (_, index) => ({ id: index }));
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null });
    return Response.json({ success: true, result: [{ results: rows }] });
  }) as typeof fetch;
  try {
    const { text, isError } = await callTool(h, "database.query", { database: "db-1", sql: "SELECT id FROM notes;" });
    assert.equal(isError, false);
    const result = JSON.parse(text) as { rows: { id: number }[]; limit: number };
    assert.equal(result.limit, 100);
    assert.equal(result.rows.length, 100, "the statement's own size never decides how many rows come back");
    assert.deepEqual((calls[0]!.body as { sql: string }).sql, "SELECT * FROM (SELECT id FROM notes) LIMIT 100");
  } finally {
    globalThis.fetch = real;
  }
});

test("database.query refuses anything that is not one SELECT, and a database that is not bound", async () => {
  const h = await harness({ scriptName: "shop-web" });
  await writeInfraDocument(h.env, "account-1", "shop-web", document);
  const real = globalThis.fetch;
  let called = 0;
  globalThis.fetch = (async () => {
    called += 1;
    return Response.json({ success: true, result: [{ results: [] }] });
  }) as typeof fetch;
  try {
    const refused: [string, string][] = [
      ["DELETE FROM notes", "not_select"],
      ["SELECT 1; DROP TABLE notes", "not_select"],
      ["PRAGMA table_info(notes)", "not_select"],
      ["  ", "invalid_input"],
    ];
    for (const [sql, expected] of refused) {
      const { text, isError } = await callTool(h, "database.query", { database: "db-1", sql });
      assert.equal(isError, true, sql);
      assert.equal(text, expected, sql);
    }
    assert.equal(called, 0, "nothing reached Cloudflare");

    const unbound = await callTool(h, "database.query", { database: "db-other", sql: "SELECT 1" });
    assert.equal(unbound.isError, true);
    assert.equal(unbound.text, "not_found");
  } finally {
    globalThis.fetch = real;
  }
});

test("a healthy runtime runs an MCP write", async () => {
  const h = await harness();
  const { isError } = await callTool(h, "projects.create", { name: "Alpha" });
  assert.equal(isError, false, "nothing refuses a write while the schema is current");
  assert.equal(h.sqlite.prepare("SELECT name FROM projects").get()!.name, "Alpha");
});

test("a failed migration refuses an MCP write as a JSON-RPC error result and keeps the reads", async () => {
  const h = await harness();
  // The ledger's checksum for an applied version no longer matches the embedded SQL, so the migrator stops and refuses
  // writes until someone fixes it.
  h.sqlite.prepare("UPDATE schema_migrations SET checksum = ? WHERE version = 1").run("0".repeat(64));

  const response = await rpc(h, {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "projects.create", arguments: { name: "Alpha" } },
  });
  assert.equal(response.status, 200, "a refused tool call is a result, not a transport error");
  const body = (await response.json()) as { id: number; result: { content: { text: string }[]; isError: boolean } };
  assert.equal(body.id, 7, "the client's id comes back so it can match the call");
  assert.equal(body.result.isError, true);
  assert.equal(body.result.content[0]!.text, "migration_failed");
  assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS count FROM projects").get()!.count, 0, "nothing was written");

  const list = await callTool(h, "projects.list");
  assert.equal(list.isError, false, "a read operation still runs");
  const feed = await callTool(h, "activity.list");
  assert.equal(feed.isError, false, "a connect-level read still runs");
  const tools = await rpc(h, { jsonrpc: "2.0", id: 8, method: "tools/list" });
  assert.equal(tools.status, 200, "the client can still discover the tools");
});

test("a schema ahead of this code refuses an MCP write and keeps the reads", async () => {
  const h = await harness();
  h.sqlite
    .prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (99, '0099_future.sql', ?, ?)")
    .run("f".repeat(64), new Date().toISOString());

  const write = await callTool(h, "projects.update", { id: "p1", name: "Alpha" });
  assert.equal(write.isError, true);
  assert.equal(write.text, "schema_ahead");
  assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS count FROM projects").get()!.count, 0);

  const read = await callTool(h, "projects.list");
  assert.equal(read.isError, false);
});

test("every tool call writes a sealed activity row and stores no result", async () => {
  const h = await harness();
  await callTool(h, "activity.list");
  const rows = h.sqlite.prepare("SELECT tool, event, summary, payload, actor_kind FROM activity ORDER BY seq").all() as {
    tool: string;
    event: string;
    summary: string;
    payload: string | null;
    actor_kind: string;
  }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.tool, "activity.list");
  assert.equal(rows[0]!.event, "tool.end");
  assert.equal(rows[0]!.actor_kind, "agent");
  assert.notEqual(rows[0]!.summary, "Called activity.list over MCP", "the summary is sealed at rest");
  assert.equal(await openField(FIELD_KEY, F.activitySummary, rows[0]!.summary), "Called activity.list over MCP");
  assert.deepEqual(JSON.parse(rows[0]!.payload ?? "{}"), {}, "no results are stored");
});

test("a failed tool call is an error result and a sealed tool.error row", async () => {
  const h = await harness();
  const unknown = await callTool(h, "nope.nope");
  assert.equal(unknown.isError, true);
  assert.equal(unknown.text, "unknown_tool");
  const rows = h.sqlite.prepare("SELECT event, tool, summary FROM activity").all() as { event: string; tool: string; summary: string }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.event, "tool.error");
  assert.equal(rows[0]!.tool, "nope.nope");
  assert.equal(await openField(FIELD_KEY, F.activitySummary, rows[0]!.summary), "nope.nope failed: unknown_tool");
});

async function seal(env: Env, column: string, value: string): Promise<string | null> {
  const { sealField } = await import("../connect/fields.ts");
  return sealField(env.FIELD_KEY, column, value);
}
