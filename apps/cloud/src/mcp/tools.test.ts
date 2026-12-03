import { isCloudRoute } from "../allowlist.ts";
import type { Env } from "../env.ts";
import { resetCfTokenCache } from "./cf-token.ts";
import { encryptToken } from "./crypto.ts";
import { createFakeD1, projectOpen, type SqliteDb } from "./fake-d1.ts";
import { handleMcp } from "./mcp.ts";
import { provisionGate } from "../free-tier.ts";
import { checkedOptionalArgs, SEQ_MAX_ATTEMPTS, toolDefinitions } from "./tools.ts";

const cases: [string, () => Promise<void> | void][] = [];
function test(name: string, fn: () => Promise<void> | void): void {
  cases.push([name, fn]);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const ORIGIN = "https://mcp.example.com";
const NOW = "2026-01-01T00:00:00.000Z";

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type World = {
  sqlite: SqliteDb;
  env: Env;
  /** Hook run right after the seq read, to simulate a competing writer. */
  afterSeqRead: { run: (() => void) | null };
  rpc(token: string | null, body: unknown): Promise<Response>;
  call(token: string, name: string, args?: Record<string, unknown>, meta?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
};

async function setup(): Promise<World> {
  resetCfTokenCache();
  const { db, sqlite } = createFakeD1();
  const afterSeqRead: World["afterSeqRead"] = { run: null };
  const realPrepare = db.prepare.bind(db);
  const wrapped = {
    batch: db.batch.bind(db),
    prepare: (sql: string) => {
      const statement = realPrepare(sql);
      if (!sql.includes("MAX(seq)")) return statement;
      return {
        bind: (...params: unknown[]) => {
          const bound = statement.bind(...params);
          return {
            ...bound,
            first: async () => {
              const result = await bound.first();
              afterSeqRead.run?.();
              return result;
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  for (const [org, acct, conn, cfAccount, name] of [
    ["org-a", "acct-a", "conn-a", "cfa-a", "Alpha Account"],
    ["org-b", "acct-b", "conn-b", "cfa-b", "Beta Account"],
  ] as const) {
    sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('${acct}', '${acct}@x.com', '${NOW}')`);
    sqlite.exec(`INSERT INTO organizations (id, name, created_at) VALUES ('${org}', '${org}', '${NOW}')`);
    sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('${org}', '${acct}', 'owner', '${NOW}')`);
    sqlite.exec(
      `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, scopes, created_at, updated_at)
       VALUES ('${conn}', '${acct}', 'u-${acct}', '${cfAccount}', '${name}', 'enc', 's', '${NOW}', '${NOW}')`,
    );
  }
  const env = { DB: wrapped } as Env;
  const rpc = (token: string | null, body: unknown) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    return handleMcp(new Request(`${ORIGIN}/mcp`, { method: "POST", headers, body: JSON.stringify(body) }), env);
  };
  const call: World["call"] = async (token, name, args = {}, meta) => {
    const response = await rpc(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });
    const json = (await response.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: json.result.content[0]!.text, isError: json.result.isError === true };
  };
  return { sqlite, env, afterSeqRead, rpc, call };
}

async function mint(world: World, token: string, who: { org: string; acct: string; conn: string }, expiresAt = "2999-01-01T00:00:00.000Z") {
  world.sqlite
    .prepare("INSERT INTO access_tokens (token_hash, client_id, account_id, org_id, connection_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(await sha256Hex(token), "client-1", who.acct, who.org, who.conn, expiresAt, NOW);
}
const A = { org: "org-a", acct: "acct-a", conn: "conn-a" };
const B = { org: "org-b", acct: "acct-b", conn: "conn-b" };

/** SQL predicate for a Project by name: names are sealed at rest, so match the keyed hash (with or without KEY) or legacy plaintext. */
const nameIs = (name: string, alias = "") =>
  `(${alias}name_hash IN (fp_hash('${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}', 'projects.name', '${name}'), fp_hash(NULL, 'projects.name', '${name}')) OR ${alias}name = '${name}')`;

function count(world: World, sql: string, ...params: unknown[]): number {
  return Number((world.sqlite.prepare(sql).get(...params) as { n: number }).n);
}

test("POST /mcp is an allowed cloud route", () => {
  assert(isCloudRoute("POST", "/mcp"), "POST /mcp routed");
  assert(!isCloudRoute("GET", "/mcp"), "GET /mcp not routed");
});

test("401 carries WWW-Authenticate for missing, unknown, expired and revoked-connection tokens", async () => {
  const world = await setup();
  await mint(world, "expired", A, "2000-01-01T00:00:00.000Z");
  await mint(world, "revoked", B);
  world.sqlite.exec(`UPDATE cf_connections SET revoked_at = '${NOW}' WHERE id = 'conn-b'`);
  for (const token of [null, "unknown", "expired", "revoked"]) {
    const response = await world.rpc(token, { jsonrpc: "2.0", id: 1, method: "ping" });
    assertEqual(response.status, 401, `status for ${token}`);
    assertEqual(
      response.headers.get("www-authenticate"),
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`,
      `header for ${token}`,
    );
  }
});

test("initialize, tools/list, ping, unknown method and notifications/initialized", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  const init = (await (await world.rpc("tok-a", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).json()) as {
    result: { capabilities: { tools: unknown }; serverInfo: { name: string } };
  };
  assert(init.result.capabilities.tools, "tools capability");
  const list = (await (await world.rpc("tok-a", { jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as { result: { tools: { name: string }[] } };
  assertEqual(list.result.tools.map((tool) => tool.name).join(","), "projects.list,projects.repoint,projects.create,projects.import,resources.discover,resources.list,resources.attach,resources.detach,resources.provision,resources.acquire,d1.report,workers.update_from_artifact,previews.list,previews.delete", "tool names");
  const ping = (await (await world.rpc("tok-a", { jsonrpc: "2.0", id: 3, method: "ping" })).json()) as { result: unknown };
  assertEqual(JSON.stringify(ping.result), "{}", "ping");
  const unknown = await world.rpc("tok-a", { jsonrpc: "2.0", id: 4, method: "nope/nothing" });
  assertEqual(unknown.status, 200, "unknown method is not an HTTP error");
  assertEqual(((await unknown.json()) as { error: { code: number } }).error.code, -32601, "method not found code");
  const notification = await world.rpc("tok-a", { jsonrpc: "2.0", method: "notifications/initialized" });
  assertEqual(notification.status, 202, "notification status");
  assertEqual(await notification.text(), "", "notification body");
});

test("projects.create then projects.list returns it with cf_account_name", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  const created = await world.call("tok-a", "projects.create", { name: "shop", mode: "production", primary_script: "shop-worker" });
  assert(!created.isError, `create ok: ${created.text}`);
  const listed = JSON.parse((await world.call("tok-a", "projects.list")).text) as { projects: { name: string; cf_account_name: string; mode: string }[] };
  assertEqual(listed.projects.length, 1, "one project");
  assertEqual(listed.projects[0]!.name, "shop", "name");
  assertEqual(listed.projects[0]!.cf_account_name, "Alpha Account", "cf_account_name");
  const row = world.sqlite.prepare("SELECT connection_id, created_by_account_id FROM projects").get() as { connection_id: string; created_by_account_id: string };
  assertEqual(row.connection_id, "conn-a", "connection from token");
  assertEqual(row.created_by_account_id, "acct-a", "creator from token");
  // create wrote tool.end; list wrote tool.end only (no tool.start anywhere)
  assertEqual(count(world, "SELECT count(*) AS n FROM activity WHERE event = 'tool.end'"), 2, "tool.end rows");
  assertEqual(count(world, "SELECT count(*) AS n FROM activity WHERE event <> 'tool.end'"), 0, "no other events");
  const activity = world.sqlite.prepare("SELECT actor_kind, actor_client_id, actor_account_id FROM activity WHERE tool = 'projects.create'").get() as Record<string, string>;
  assertEqual(activity.actor_kind, "agent", "actor kind");
  assertEqual(activity.actor_client_id, "client-1", "actor client");
  const createdId = (JSON.parse(created.text) as { project: { id: string } }).project.id;
  const createRow = world.sqlite.prepare("SELECT payload FROM activity WHERE tool = 'projects.create'").get() as { payload: string };
  assertEqual(createRow.payload, JSON.stringify({ changes: [{ kind: "project", op: "create", id: createdId }] }), "standard create change");
});

test("org isolation: token A cannot see or create into org B", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  await mint(world, "tok-b", B);
  await world.call("tok-b", "projects.create", { name: "secret", mode: "preview" });
  const listed = JSON.parse((await world.call("tok-a", "projects.list")).text) as { projects: unknown[] };
  assertEqual(listed.projects.length, 0, "A sees nothing of B");
  const created = await world.call("tok-a", "projects.create", { name: "mine", mode: "preview" });
  assert(!created.isError, "A creates");
  assertEqual(count(world, "SELECT count(*) AS n FROM projects WHERE org_id = 'org-b'"), 1, "org B unchanged");
  assertEqual(count(world, `SELECT count(*) AS n FROM projects WHERE org_id = 'org-a' AND ${nameIs('mine')}`), 1, "landed in org A");
});

test("org/account parameters smuggled into arguments change nothing", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  await world.call("tok-a", "projects.create", {
    name: "p",
    mode: "preview",
    org_id: "org-b",
    orgId: "org-b",
    account_id: "acct-b",
    connection_id: "conn-b",
  });
  const row = world.sqlite.prepare(`SELECT org_id, connection_id, created_by_account_id FROM projects WHERE ${nameIs('p')}`).get() as Record<string, string>;
  assertEqual(row.org_id, "org-a", "org from token");
  assertEqual(row.connection_id, "conn-a", "connection from token");
  assertEqual(row.created_by_account_id, "acct-a", "account from token");
  await world.call("tok-a", "projects.list", { org_id: "org-b" });
  assertEqual(count(world, "SELECT count(*) AS n FROM activity WHERE org_id = 'org-b'"), 0, "nothing logged in org B");
});

test("duplicate name refused in the same org, allowed in another", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  await mint(world, "tok-b", B);
  assert(!(await world.call("tok-a", "projects.create", { name: "dup", mode: "production" })).isError, "first ok");
  const again = await world.call("tok-a", "projects.create", { name: "dup", mode: "preview" });
  assert(again.isError && again.text.includes("already exists"), `duplicate refused: ${again.text}`);
  assertEqual(count(world, "SELECT count(*) AS n FROM activity WHERE tool = 'projects.create'"), 1, "refusal logs nothing");
  assert(!(await world.call("tok-b", "projects.create", { name: "dup", mode: "production" })).isError, "other org ok");
});

test("seq conflict retries and lands with the next value", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  let injected = false;
  world.afterSeqRead.run = () => {
    if (injected) return;
    injected = true;
    world.sqlite.exec(
      `INSERT INTO activity (id, org_id, seq, actor_kind, event, summary, created_at) VALUES ('rival', 'org-a', 1, 'user', 'ui.x', 'rival', '${NOW}')`,
    );
  };
  const created = await world.call("tok-a", "projects.create", { name: "retry", mode: "preview" });
  assert(!created.isError, `created: ${created.text}`);
  const seqs = (world.sqlite.prepare("SELECT seq FROM activity WHERE org_id = 'org-a' ORDER BY seq").all() as { seq: number }[]).map((row) => row.seq);
  assertEqual(seqs.join(","), "1,2", "rival 1, ours 2");
  assertEqual(count(world, `SELECT count(*) AS n FROM projects WHERE ${nameIs('retry')}`), 1, "project landed once");
});

test("activity is atomic with the write: persistent conflict leaves neither row", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  let next = 1;
  world.afterSeqRead.run = () => {
    world.sqlite.exec(
      `INSERT INTO activity (id, org_id, seq, actor_kind, event, summary, created_at) VALUES ('rival-${next}', 'org-a', ${next}, 'user', 'ui.x', 'rival', '${NOW}')`,
    );
    next++;
  };
  let result: { text: string; isError: boolean } | null = null;
  let threw = false;
  try {
    result = await world.call("tok-a", "projects.create", { name: "atomic", mode: "preview" });
  } catch {
    threw = true;
  }
  assert(!threw, "exhaustion does not throw");
  assert(result?.isError === true && result.text === "Server busy, retry the call", `busy tool error: ${result?.text}`);
  assertEqual(next - 1, SEQ_MAX_ATTEMPTS, "attempts bounded");
  assertEqual(count(world, "SELECT count(*) AS n FROM projects"), 0, "no project row");
  assertEqual(count(world, "SELECT count(*) AS n FROM activity WHERE tool = 'projects.create'"), 0, "no activity row");
});

test("projects.list also returns the busy tool error when seq is exhausted", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  let next = 1;
  world.afterSeqRead.run = () => {
    world.sqlite.exec(
      `INSERT INTO activity (id, org_id, seq, actor_kind, event, summary, created_at) VALUES ('rival-${next}', 'org-a', ${next}, 'user', 'ui.x', 'rival', '${NOW}')`,
    );
    next++;
  };
  const result = await world.call("tok-a", "projects.list");
  assert(result.isError && result.text === "Server busy, retry the call", "busy tool error");
  assertEqual(count(world, "SELECT count(*) AS n FROM activity WHERE tool = 'projects.list'"), 0, "no list activity");
});

test("actor_label is capped and stripped of control characters", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  await world.call("tok-a", "projects.list", {}, { actor_label: `Cursor\n${"x".repeat(500)}` });
  const row = world.sqlite.prepare("SELECT actor_label FROM activity").get() as { actor_label: string };
  assert(row.actor_label.length <= 80, "label capped");
  assert(!row.actor_label.includes("\n"), "no newline");
});

function registerClient(world: World, name: string): void {
  world.sqlite.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)").run("client-1", name, "[]", NOW);
}
function lastLabel(world: World): string | null {
  return (world.sqlite.prepare("SELECT actor_label FROM activity ORDER BY seq DESC LIMIT 1").get() as { actor_label: string | null }).actor_label;
}

test("actor_label falls back to the registered client name when no _meta label is sent", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  registerClient(world, "Claude");
  await world.call("tok-a", "projects.list");
  assertEqual(lastLabel(world), "Claude", "registered name");
});

test("a supplied _meta actor_label wins over the registered client name", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  registerClient(world, "Claude");
  await world.call("tok-a", "projects.list", {}, { actor_label: "Cursor" });
  assertEqual(lastLabel(world), "Cursor", "supplied label");
});

test("a registered client name with control characters or over 80 chars is cleaned", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  registerClient(world, `Evil\nName\u0000${"y".repeat(200)}`);
  await world.call("tok-a", "projects.list");
  const label = lastLabel(world)!;
  assert(label.length <= 80, "name capped");
  assert(!/[\u0000-\u001f\u007f]/.test(label), "no control characters");
  assert(label.startsWith("Evil Name "), `cleaned: ${label}`);
});

test("a token whose client is not registered gets a NULL actor_label", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  await world.call("tok-a", "projects.list");
  assertEqual(lastLabel(world), null, "no label");
});

// ---- resources.* and d1.report ----

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

type CfFake = { calls: string[]; databases: { uuid: string; name: string }[]; tokenResponse: () => Response; reports: unknown[] };

/** Enables Cloudflare for the world and fakes fetch (token endpoint + D1 API) for one run. */
async function withCf(world: World, run: (cf: CfFake) => Promise<void>): Promise<void> {
  Object.assign(world.env, {
    TOKEN_ENCRYPTION_KEY: KEY,
    MCP_OAUTH_CLIENT_ID: "mcp-id",
    MCP_OAUTH_CLIENT_SECRET: "mcp-secret",
    MCP_OAUTH_REDIRECT_URI: "https://mcp.example.com/cb",
  });
  const enc = await encryptToken(KEY, "R0");
  world.sqlite.exec(`UPDATE cf_connections SET refresh_token_enc = '${enc}'`);
  const cf: CfFake = {
    calls: [],
    databases: [
      { uuid: "db-1", name: "main" },
      { uuid: "db-2", name: "extra" },
    ],
    tokenResponse: () => Response.json({ access_token: "access-1", expires_in: 3600 }),
    reports: [],
  };
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/oauth2/token")) return cf.tokenResponse();
    cf.calls.push(url);
    const path = url.replace("https://api.cloudflare.com/client/v4", "");
    const list = path.match(/^\/accounts\/([^/]+)\/d1\/database\?per_page=100$/);
    if (list) return Response.json({ result: cf.databases, result_info: { total_count: cf.databases.length } });
    const named = path.match(/^\/accounts\/([^/]+)\/d1\/database\?name=(.*)$/);
    if (named) {
      const wanted = decodeURIComponent(named[2]!);
      // Cloudflare's name filter is a substring match; the code under test must still require an exact one.
      return Response.json({ result: cf.databases.filter((database) => database.name.includes(wanted)) });
    }
    const one = path.match(/^\/accounts\/([^/]+)\/d1\/database\/([^/?]+)$/);
    if (one) {
      const found = cf.databases.find((database) => database.uuid === one[2]);
      return found ? Response.json({ result: found }) : Response.json({ errors: [{ message: "secret cf body" }] }, { status: 404 });
    }
    return new Response("{}", { status: 500 });
  }) as unknown as typeof fetch;
  try {
    await run(cf);
  } finally {
    globalThis.fetch = real;
  }
}

async function twoWorlds() {
  const world = await setup();
  await mint(world, "tok-a", A);
  await mint(world, "tok-b", B);
  return world;
}
/** Opens a sealed column value with the test KEY (plaintext rows written without a key pass through). */
const opened = (purpose: string, value: string | null) => projectOpen(KEY, purpose, value);
function lastActivity(world: World, tool: string) {
  const row = world.sqlite.prepare("SELECT event, summary, payload, project_id FROM activity WHERE tool = ? ORDER BY seq DESC LIMIT 1").get(tool) as {
    event: string;
    summary: string;
    payload: string;
    project_id: string | null;
  };
  return row && { ...row, summary: opened("activity.summary", row.summary)! };
}
async function project(world: World, token: string, name: string): Promise<string> {
  const created = JSON.parse((await world.call(token, "projects.create", { name, mode: "production" })).text) as { project: { id: string } };
  return created.project.id;
}

test("resources.discover maps attached_to, logs tool.end without changes", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    assert(!(await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1" })).isError, "attached");
    const result = await world.call("tok-a", "resources.discover", { project: "shop", kind: "d1" });
    assert(!result.isError, result.text);
    const body = JSON.parse(result.text) as { databases: { id: string; name: string; attached_to: string | null }[]; truncated: boolean };
    assertEqual(JSON.stringify(body.databases), JSON.stringify([{ id: "db-1", name: "main", attached_to: "shop" }, { id: "db-2", name: "extra", attached_to: null }]), "mapped");
    assertEqual(body.truncated, false, "not truncated");
    assert(cf.calls.some((call) => call.endsWith("/accounts/cfa-a/d1/database?per_page=100")), "uses the Project's CF account");
    const row = lastActivity(world, "resources.discover");
    assertEqual(row.event, "tool.end", "event");
    assert(!("changes" in (JSON.parse(row.payload) as object)), "no changes");
  });
});

test("resources.discover truncates at 100", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    cf.databases = Array.from({ length: 120 }, (_, i) => ({ uuid: `d${i}`, name: `n${i}` }));
    await project(world, "tok-a", "shop");
    const body = JSON.parse((await world.call("tok-a", "resources.discover", { project: "shop", kind: "d1" })).text) as { databases: unknown[]; truncated: boolean };
    assertEqual(body.databases.length, 100, "capped");
    assertEqual(body.truncated, true, "flag");
  });
});

test("resources.list returns attached rows, logs tool.end without changes, resolves by id or name", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    const id = await project(world, "tok-a", "shop");
    await world.call("tok-a", "resources.attach", { project: id, kind: "d1", cloudflare_id: "db-1", label: "primary" });
    for (const ref of [id, "shop"]) {
      const body = JSON.parse((await world.call("tok-a", "resources.list", { project: ref })).text) as { resources: { cloudflare_id: string; label: string; kind: string }[] };
      assertEqual(body.resources.length, 1, `one resource via ${ref}`);
      assertEqual(body.resources[0]!.label, "primary", "label");
    }
    const row = lastActivity(world, "resources.list");
    assertEqual(row.event, "tool.end", "event");
    assert(!("changes" in (JSON.parse(row.payload) as object)), "no changes");
  });
});

test("org isolation: A cannot discover, list, attach, detach or report on B's Project, even by id", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    const bId = await project(world, "tok-b", "secret");
    await world.call("tok-b", "resources.attach", { project: bId, kind: "d1", cloudflare_id: "db-1" });
    const resourceId = (world.sqlite.prepare("SELECT id FROM project_resources").get() as { id: string }).id;
    cf.calls.length = 0;
    for (const ref of [bId, "secret"]) {
      for (const [tool, args] of [
        ["resources.discover", { project: ref, kind: "d1" }],
        ["resources.list", { project: ref }],
        ["resources.attach", { project: ref, kind: "d1", cloudflare_id: "db-2" }],
        ["resources.detach", { project: ref, resource_id: resourceId }],
        ["d1.report", { project: ref, database: "db-1", report: "tables" }],
      ] as [string, Record<string, unknown>][]) {
        const result = await world.call("tok-a", tool, args);
        assert(result.isError && result.text === "Project not found", `${tool} via ${ref}: ${result.text}`);
      }
    }
    assertEqual(cf.calls.length, 0, "no Cloudflare call");
    assertEqual(count(world, "SELECT count(*) AS n FROM project_resources"), 1, "B's resource intact");
    assertEqual(count(world, "SELECT count(*) AS n FROM activity WHERE org_id = 'org-b' AND event = 'tool.error'"), 0, "nothing logged in B");
    const row = world.sqlite.prepare("SELECT event, project_id, payload FROM activity WHERE org_id = 'org-a' AND event = 'tool.error' LIMIT 1").get() as { event: string; project_id: string | null; payload: string };
    assertEqual(row.project_id, null, "unresolved project is null");
    assertEqual(row.payload, "{}", "empty payload");
  });
});

test("attach of a nonexistent database is refused and logged as tool.error", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    const id = await project(world, "tok-a", "shop");
    const result = await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "missing" });
    assert(result.isError && result.text === "database not found in this Cloudflare account", result.text);
    assert(!result.text.includes("secret cf body"), "cf body hidden");
    assertEqual(count(world, "SELECT count(*) AS n FROM project_resources"), 0, "nothing inserted");
    const row = lastActivity(world, "resources.attach");
    assertEqual(row.event, "tool.error", "event");
    assertEqual(row.project_id, id, "project resolved");
  });
});

test("attach held by another Project names it; re-attach to the same Project is idempotent", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    await project(world, "tok-a", "one");
    await project(world, "tok-a", "two");
    const first = JSON.parse((await world.call("tok-a", "resources.attach", { project: "one", kind: "d1", cloudflare_id: "db-1" })).text) as { resource: { id: string } };
    const refused = await world.call("tok-a", "resources.attach", { project: "two", kind: "d1", cloudflare_id: "db-1" });
    assert(refused.isError && refused.text.includes('"one"'), `names holder: ${refused.text}`);
    const again = await world.call("tok-a", "resources.attach", { project: "one", kind: "d1", cloudflare_id: "db-1" });
    assert(!again.isError, again.text);
    assertEqual((JSON.parse(again.text) as { resource: { id: string } }).resource.id, first.resource.id, "same resource returned");
    assertEqual(count(world, "SELECT count(*) AS n FROM project_resources"), 1, "still one row");
  });
});

test("attach writes the row and activity in one batch with changes[]", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    const id = await project(world, "tok-a", "shop");
    const body = JSON.parse((await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1", label: "main" })).text) as { resource: { id: string } };
    const row = lastActivity(world, "resources.attach");
    assertEqual(row.event, "tool.end", "event");
    assertEqual(row.project_id, id, "project");
    assertEqual(row.payload, JSON.stringify({ changes: [{ kind: "resource", id: body.resource.id, op: "attach" }] }), "payload");

    // a persistent seq conflict rolls back the resource insert too
    await world.call("tok-a", "resources.detach", { project: "shop", resource_id: body.resource.id });
    let next = 0;
    world.afterSeqRead.run = () => {
      const seq = count(world, "SELECT COALESCE(MAX(seq), 0) AS n FROM activity WHERE org_id = 'org-a'") + 1;
      world.sqlite.exec(`INSERT INTO activity (id, org_id, seq, actor_kind, event, summary, created_at) VALUES ('r-${next++}', 'org-a', ${seq}, 'user', 'ui.x', 'rival', '${NOW}')`);
    };
    const busy = await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-2" });
    assert(busy.isError && busy.text === "Server busy, retry the call", busy.text);
    assertEqual(count(world, "SELECT count(*) AS n FROM project_resources"), 0, "no resource row after rollback");
    world.afterSeqRead.run = null;
  });
});

test("a seq conflict on attach retries and still commits both rows", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    await project(world, "tok-a", "shop");
    let injected = false;
    world.afterSeqRead.run = () => {
      if (injected) return;
      injected = true;
      world.sqlite.exec(`INSERT INTO activity (id, org_id, seq, actor_kind, event, summary, created_at) VALUES ('rival', 'org-a', 2, 'user', 'ui.x', 'rival', '${NOW}')`);
    };
    const result = await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1" });
    assert(!result.isError, result.text);
    assertEqual(count(world, "SELECT count(*) AS n FROM project_resources"), 1, "resource committed once");
    assertEqual(count(world, "SELECT count(*) AS n FROM activity WHERE tool = 'resources.attach'"), 1, "activity committed once");
  });
});

test("detach then attach to another Project works; unknown resource refused", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    await project(world, "tok-a", "one");
    await project(world, "tok-a", "two");
    const attached = JSON.parse((await world.call("tok-a", "resources.attach", { project: "one", kind: "d1", cloudflare_id: "db-1" })).text) as { resource: { id: string } };
    const wrongProject = await world.call("tok-a", "resources.detach", { project: "two", resource_id: attached.resource.id });
    assert(wrongProject.isError && wrongProject.text === "Resource not found", wrongProject.text);
    cf.calls.length = 0;
    const detached = await world.call("tok-a", "resources.detach", { project: "one", resource_id: attached.resource.id });
    assertEqual(detached.text, JSON.stringify({ ok: true }), "ok");
    assertEqual(cf.calls.length, 0, "detach makes no Cloudflare call");
    assertEqual(lastActivity(world, "resources.detach").payload, JSON.stringify({ changes: [{ kind: "resource", id: attached.resource.id, op: "detach" }] }), "payload");
    const moved = await world.call("tok-a", "resources.attach", { project: "two", kind: "d1", cloudflare_id: "db-1" });
    assert(!moved.isError, moved.text);
  });
});

test("d1.report on an unattached database id is refused", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    const result = await world.call("tok-a", "d1.report", { project: "shop", database: "db-1", report: "tables" });
    assert(result.isError && result.text === "Database is not attached to this Project", result.text);
    assert(cf.calls.every((call) => call.includes("?name=")), "only a name lookup, no report query");
    assertEqual(lastActivity(world, "d1.report").event, "tool.error", "tool.error row");
  });
});

test("d1.report on an attached database reaches the renderer by id or Cloudflare name", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1", label: "primary" });
    cf.calls.length = 0;
    for (const database of ["db-1", "main"]) {
      const result = await world.call("tok-a", "d1.report", { project: "shop", database, report: "tables" });
      // Rendering is tested elsewhere; here we only prove the call was dispatched past the attach check.
      assert(result.text !== "Database is not attached to this Project", `dispatched for ${database}: ${result.text}`);
    }
    assert(cf.calls.length > 0, "renderer called Cloudflare");
    assert(cf.calls.every((call) => call.includes("/accounts/cfa-a/d1/database") && (call.includes("?name=main") || call.includes("/d1/database/db-1"))), "queried the resolved id in the Project's account");
  });
});

test("cfTokenFor failures surface as tool errors with tool.error activity", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    const id = await project(world, "tok-a", "shop");
    cf.tokenResponse = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    const reconnect = await world.call("tok-a", "resources.discover", { project: "shop", kind: "d1" });
    assert(reconnect.isError && reconnect.text === "Reconnect required: sign in with Cloudflare again", reconnect.text);
    assertEqual(lastActivity(world, "resources.discover").event, "tool.error", "tool.error");
    assertEqual(lastActivity(world, "resources.discover").project_id, id, "project id kept");
    cf.tokenResponse = () => Response.json({ error: "server_error" }, { status: 503 });
    const unavailable = await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1" });
    assert(unavailable.isError && unavailable.text === "Cloudflare unavailable, retry", unavailable.text);
    assertEqual(lastActivity(world, "resources.attach").event, "tool.error", "tool.error");
    assertEqual(count(world, "SELECT count(*) AS n FROM project_resources"), 0, "nothing attached");
  });
});

test("invalid arguments are refused as tool errors, never thrown", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    await project(world, "tok-a", "shop");
    for (const [tool, args] of [
      ["resources.discover", { project: "shop", kind: "kv" }],
      ["resources.list", { project: "shop", extra: 1 }],
      ["resources.attach", { project: "shop", kind: "d1" }],
      ["resources.detach", { project: 5, resource_id: "x" }],
    ] as [string, Record<string, unknown>][]) {
      const result = await world.call("tok-a", tool, args);
      assert(result.isError, `${tool} refused: ${result.text}`);
    }
  });
});

test("resolveProject prefers an id match over another Project's name", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    const firstId = await project(world, "tok-a", "first");
    await project(world, "tok-a", firstId);
    await world.call("tok-a", "resources.attach", { project: firstId, kind: "d1", cloudflare_id: "db-1" });
    const owner = world.sqlite.prepare("SELECT project_id FROM project_resources WHERE cloudflare_id = 'db-1'").get() as { project_id: string };
    assertEqual(owner.project_id, firstId, "id match wins over a Project named with that id");
  });
});

test("d1.report refuses an unknown argument and logs tool.error", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    cf.calls.length = 0;
    const result = await world.call("tok-a", "d1.report", { project: "shop", database: "db-1", report: "tables", bogus: 1 });
    assert(result.isError && result.text === "Unknown argument: bogus", result.text);
    assertEqual(lastActivity(world, "d1.report").event, "tool.error", "tool.error row");
    assertEqual(cf.calls.length, 0, "no Cloudflare call");
  });
});

test("every optional key's checkArgs type equals its advertised schema type", () => {
  // projects.create validates primary_script itself (value rules need null handling), so it is the one unchecked optional key.
  const selfValidated: Record<string, string[]> = { "projects.create": ["primary_script"] };
  for (const tool of toolDefinitions) {
    const schema = tool.inputSchema as { properties: Record<string, { type: string }>; required?: readonly string[] };
    const required = schema.required ?? [];
    const checked = (checkedOptionalArgs as Record<string, Record<string, string>>)[tool.name] ?? {};
    const optional = Object.keys(schema.properties).filter((key) => !required.includes(key));
    for (const key of optional) {
      if (selfValidated[tool.name]?.includes(key)) continue;
      assert(key in checked, `${tool.name}.${key} is optional but not type-checked by checkArgs`);
      assertEqual(checked[key], schema.properties[key]!.type, `${tool.name}.${key} checkArgs type`);
    }
    for (const key of Object.keys(checked)) assert(optional.includes(key), `${tool.name}.${key} is checked but not an optional schema property`);
  }
});

test("d1.report optional args: a valid value reaches the D1 query, a wrong type is refused before any Cloudflare call", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1" });
    const base = { project: "shop", database: "db-1", report: "rows", table: "items" };
    const valid: Record<string, unknown>[] = [
      { page: 2 },
      { page_size: 50 },
      { sort: { field: "id", dir: "asc" } },
      { filters: [{ field: "id", op: "equals", value: "1" }] },
    ];
    for (const extra of valid) {
      cf.calls.length = 0;
      await world.call("tok-a", "d1.report", { ...base, ...extra });
      assert(cf.calls.some((call) => call.endsWith("/d1/database/db-1/query")), `reached D1 query for ${JSON.stringify(extra)}`);
    }
    const wrong: [Record<string, unknown>, string][] = [
      [{ page: "2" }, "page must be an integer"],
      [{ page_size: "50" }, "page_size must be an integer"],
      [{ sort: "id" }, "sort must be an object"],
      [{ filters: {} }, "filters must be an array"],
      [{ table: 5 }, "table must be a string"],
    ];
    for (const [extra, message] of wrong) {
      cf.calls.length = 0;
      const before = count(world, "SELECT count(*) AS n FROM activity WHERE tool = 'd1.report' AND event = 'tool.error'");
      const result = await world.call("tok-a", "d1.report", { ...base, ...extra });
      assert(result.isError && result.text === message, `${JSON.stringify(extra)}: ${result.text}`);
      assertEqual(cf.calls.length, 0, `no Cloudflare call for ${JSON.stringify(extra)}`);
      assertEqual(count(world, "SELECT count(*) AS n FROM activity WHERE tool = 'd1.report' AND event = 'tool.error'"), before + 1, "tool.error row");
    }
  });
});

test("resources.discover separates 401/403 from other Cloudflare failures", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    await project(world, "tok-a", "shop");
    const inner = globalThis.fetch;
    for (const [status, expected] of [
      [401, "Cloudflare denied access to this account's databases"],
      [403, "Cloudflare denied access to this account's databases"],
      [500, "Cloudflare unavailable, retry"],
    ] as [number, string][]) {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input).includes("/d1/database?")) return new Response("{}", { status });
        return inner(input);
      }) as unknown as typeof fetch;
      const result = await world.call("tok-a", "resources.discover", { project: "shop", kind: "d1" });
      assert(result.isError && result.text === expected, `${status}: ${result.text}`);
    }
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/d1/database?")) throw new Error("network");
      return inner(input);
    }) as unknown as typeof fetch;
    const network = await world.call("tok-a", "resources.discover", { project: "shop", kind: "d1" });
    assert(network.isError && network.text === "Cloudflare unavailable, retry", network.text);
    globalThis.fetch = inner;
  });
});

test("attach without a label stores NULL, and d1.report resolves by Cloudflare name", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    const attached = JSON.parse((await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1" })).text) as { resource: { label: string | null } };
    assertEqual(attached.resource.label, null, "label not auto-filled");
    const stored = world.sqlite.prepare("SELECT label FROM project_resources WHERE cloudflare_id = 'db-1'").get() as { label: string | null };
    assertEqual(opened("project_resources.label", stored.label), null, "stored label");
    cf.calls.length = 0;
    const result = await world.call("tok-a", "d1.report", { project: "shop", database: "main", report: "tables" });
    assert(result.text !== "Database is not attached to this Project", `resolved by name: ${result.text}`);
    assert(cf.calls.some((call) => call.includes("?name=main")), "name lookup made");
    assert(cf.calls.some((call) => call.includes("/d1/database/db-1")), "renderer called Cloudflare for db-1");
  });
});

test("d1.report never resolves by label: a Cloudflare name beats a label of the same text", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    cf.databases = [
      { uuid: "db-1", name: "main" },
      { uuid: "db-2", name: "prod" },
    ];
    await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1", label: "prod" });
    await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-2" });
    cf.calls.length = 0;
    const result = await world.call("tok-a", "d1.report", { project: "shop", database: "prod", report: "tables" });
    assert(result.text !== "Database is not attached to this Project", result.text);
    const reads = cf.calls.filter((call) => !call.includes("?name="));
    assert(reads.length > 0 && reads.every((call) => call.includes("/d1/database/db-2")), `read db-2 only: ${reads.join(",")}`);
  });
});

test("d1.report refuses a label-only value, an unattached Cloudflare name, and an ambiguous name", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1", label: "nickname" });
    const labelOnly = await world.call("tok-a", "d1.report", { project: "shop", database: "nickname", report: "tables" });
    assert(labelOnly.isError && labelOnly.text === "Database is not attached to this Project", labelOnly.text);
    const unattached = await world.call("tok-a", "d1.report", { project: "shop", database: "extra", report: "tables" });
    assert(unattached.isError && unattached.text === "Database is not attached to this Project", unattached.text);
    cf.databases = [
      { uuid: "db-1", name: "twin" },
      { uuid: "db-2", name: "twin" },
    ];
    const ambiguous = await world.call("tok-a", "d1.report", { project: "shop", database: "twin", report: "tables" });
    assert(ambiguous.isError && ambiguous.text.startsWith('More than one Cloudflare database is named "twin"'), ambiguous.text);
    // Substring-only matches are not exact matches.
    cf.databases = [{ uuid: "db-1", name: "twin-two" }];
    const partial = await world.call("tok-a", "d1.report", { project: "shop", database: "twin", report: "tables" });
    assert(partial.isError && partial.text === "Database is not attached to this Project", partial.text);
  });
});

test("d1.report with an attached id makes no name lookup", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1" });
    cf.calls.length = 0;
    await world.call("tok-a", "d1.report", { project: "shop", database: "db-1", report: "tables" });
    assert(cf.calls.length > 0 && cf.calls.every((call) => !call.includes("?name=")), `no name lookup: ${cf.calls.join(",")}`);
  });
});

test("d1.report does not resolve a database attached to another Project or org", async () => {
  const world = await twoWorlds();
  await withCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    await project(world, "tok-a", "other");
    const bId = await project(world, "tok-b", "theirs");
    await world.call("tok-a", "resources.attach", { project: "other", kind: "d1", cloudflare_id: "db-1" });
    for (const database of ["db-1", "main"]) {
      const result = await world.call("tok-a", "d1.report", { project: "shop", database, report: "tables" });
      assert(result.isError && result.text === "Database is not attached to this Project", `${database}: ${result.text}`);
    }
    const foreign = await world.call("tok-a", "d1.report", { project: bId, database: "db-1", report: "tables" });
    assert(foreign.isError && foreign.text === "Project not found", foreign.text);
    assert(cf.calls.every((call) => call.includes("?name=") || call.includes("/d1/database/db-1")), "no unexpected calls");
  });
});

test("d1.report name lookup maps Cloudflare denial and failure without leaking", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    await project(world, "tok-a", "shop");
    const inner = globalThis.fetch;
    for (const [status, expected] of [
      [403, "Cloudflare denied access to this account's databases"],
      [500, "Cloudflare unavailable, retry"],
    ] as const) {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input).includes("?name=")) return new Response("secret cf body", { status });
        return inner(input);
      }) as typeof fetch;
      const result = await world.call("tok-a", "d1.report", { project: "shop", database: "main", report: "tables" });
      assert(result.isError && result.text === expected, result.text);
    }
    globalThis.fetch = inner;
  });
});

// ---- resources.provision and resources.acquire ----

type FakeDb = { uuid: string; name: string; file_size?: number };
type ProvisionCf = {
  calls: { method: string; path: string }[];
  databases: FakeDb[];
  create: (name: string) => Response;
  failList: boolean;
  /** Runs once, right before the create response is returned (simulates a competing creator). */
  beforeCreate: (() => void) | null;
};

async function withProvisionCf(world: World, run: (cf: ProvisionCf) => Promise<void>): Promise<void> {
  world.sqlite.exec("UPDATE cf_connections SET scopes = 'account-settings.read d1.read d1.write'");
  let created = 0;
  const cf: ProvisionCf = {
    calls: [],
    databases: [],
    create: (name) => {
      const uuid = `new-${++created}`;
      cf.databases.push({ uuid, name });
      return Response.json({ success: true, result: { uuid, name } });
    },
    failList: false,
    beforeCreate: null,
  };
  await withCf(world, async () => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/oauth2/token")) return inner(input, init);
      const method = init?.method ?? "GET";
      const path = url.replace("https://api.cloudflare.com./client/v4", "").replace("https://api.cloudflare.com/client/v4", "");
      cf.calls.push({ method, path });
      const list = path.match(/^\/accounts\/[^/]+\/d1\/database\?(.*)$/);
      if (list && method === "GET") {
        if (cf.failList) return new Response("secret cf body", { status: 500 });
        const query = new URLSearchParams(list[1]);
        const wanted = query.get("name");
        const perPage = Number(query.get("per_page") ?? 10);
        const page = Number(query.get("page") ?? 1);
        const matching = cf.databases.filter((database) => wanted === null || database.name.includes(wanted));
        return Response.json({
          result: matching.slice((page - 1) * perPage, page * perPage),
          result_info: { count: Math.min(perPage, matching.length), page, per_page: perPage, total_count: matching.length },
        });
      }
      if (path.match(/^\/accounts\/[^/]+\/d1\/database$/) && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { name: string };
        cf.beforeCreate?.();
        cf.beforeCreate = null;
        return cf.create(body.name);
      }
      const one = path.match(/^\/accounts\/[^/]+\/d1\/database\/([^/?]+)$/);
      if (one && method === "GET") {
        const found = cf.databases.find((database) => database.uuid === one[1]);
        return found ? Response.json({ result: found }) : Response.json({ errors: [{ message: "secret cf body" }] }, { status: 404 });
      }
      return new Response("{}", { status: 500 });
    }) as unknown as typeof fetch;
    await run(cf);
  });
}

const posts = (cf: ProvisionCf) => cf.calls.filter((call) => call.method === "POST");

async function withLog(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const real = console.log;
  console.log = (...parts: unknown[]) => {
    lines.push(parts.map(String).join(" "));
  };
  try {
    await run();
  } finally {
    console.log = real;
  }
  return lines;
}

test("provision creates a D1 database, attaches it, and logs one create change", async () => {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    const id = await project(world, "tok-a", "shop");
    const result = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-gate", label: "gate" });
    assert(!result.isError, result.text);
    const body = JSON.parse(result.text) as { resource: { id: string; kind: string; cloudflare_id: string; name: string; label: string }; created: boolean };
    assertEqual(body.created, true, "created");
    assertEqual(body.resource.cloudflare_id, "new-1", "uuid from result.uuid");
    assertEqual(body.resource.name, "fp-gate", "name");
    assertEqual(body.resource.label, "gate", "label");
    assertEqual(posts(cf).length, 1, "one POST");
    assert(cf.calls.some((call) => call.method === "POST" && call.path === "/accounts/cfa-a/d1/database"), "POST to the Project's account");
    const row = lastActivity(world, "resources.provision");
    assertEqual(row.event, "tool.end", "event");
    assertEqual(row.project_id, id, "project");
    assertEqual(row.payload, JSON.stringify({ changes: [{ kind: "resource", id: body.resource.id, op: "create" }] }), "payload");
    const listed = JSON.parse((await world.call("tok-a", "resources.list", { project: "shop" })).text) as { resources: { cloudflare_id: string }[] };
    assertEqual(listed.resources[0]!.cloudflare_id, "new-1", "visible in resources.list");
  });
});

test("provision and acquire: org isolation, including by id, makes no Cloudflare call", async () => {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    const bId = await project(world, "tok-b", "secret");
    cf.calls.length = 0;
    for (const ref of [bId, "secret"]) {
      for (const [tool, args] of [
        ["resources.provision", { project: ref, kind: "d1", name: "x-db" }],
        ["resources.acquire", { project: ref, config: { path: "wrangler.jsonc", text: "{}" } }],
      ] as [string, Record<string, unknown>][]) {
        const result = await world.call("tok-a", tool, args);
        assert(result.isError && result.text === "Project not found", `${tool} via ${ref}: ${result.text}`);
      }
    }
    assertEqual(cf.calls.length, 0, "no Cloudflare call");
    assertEqual(count(world, "SELECT count(*) AS n FROM project_resources"), 0, "nothing created");
    assertEqual(count(world, "SELECT count(*) AS n FROM activity WHERE org_id = 'org-b' AND event = 'tool.error'"), 0, "nothing logged in B");
  });
});

test("provision validates arguments and the name before any Cloudflare call", async () => {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    cf.calls.length = 0;
    for (const args of [
      { project: "shop", kind: "kv", name: "x" },
      { project: "shop", kind: "d1" },
      { project: "shop", kind: "d1", name: "Bad Name" },
      { project: "shop", kind: "d1", name: "ok", label: 5 },
      { project: "shop", kind: "d1", name: "ok", org_id: "org-b" },
    ]) {
      const result = await world.call("tok-a", "resources.provision", args);
      assert(result.isError, `refused: ${JSON.stringify(args)} ${result.text}`);
    }
    assertEqual(cf.calls.length, 0, "no Cloudflare call");
  });
});

test("provision without d1.write is refused before any POST; a 403 on create gives the same message", async () => {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    const message = "This Cloudflare connection cannot create databases; reconnect and approve D1 write";
    world.sqlite.exec("UPDATE cf_connections SET scopes = 'd1.read'");
    cf.calls.length = 0;
    const refused = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-one" });
    assert(refused.isError && refused.text === message, refused.text);
    assertEqual(cf.calls.length, 0, "no Cloudflare call at all");
    assertEqual(lastActivity(world, "resources.provision").event, "tool.error", "tool.error row");

    world.sqlite.exec("UPDATE cf_connections SET scopes = 'd1.read d1.write'");
    cf.create = () => Response.json({ errors: [{ message: "secret cf body" }] }, { status: 403 });
    const denied = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-one" });
    assert(denied.isError && denied.text === message, denied.text);
    assert(!denied.text.includes("secret"), "body not echoed");
    assertEqual(count(world, "SELECT count(*) AS n FROM project_resources"), 0, "nothing attached");
  });
});

test("provision existence check follows pagination, ignores partial matches, and refuses when the lookup fails", async () => {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    // 100 partial matches fill page 1; the exact name sits on page 2.
    cf.databases = [...Array.from({ length: 100 }, (_, i) => ({ uuid: `p${i}`, name: `fp-app-${i}` })), { uuid: "exact-1", name: "fp-app" }];
    const found = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-app" });
    assert(found.isError && found.text === "A D1 database named fp-app already exists (id exact-1); attach it with resources.attach", found.text);
    assertEqual(posts(cf).length, 0, "no POST");
    assert(cf.calls.some((call) => call.path.includes("name=fp-app") && call.path.includes("page=2")), "page 2 fetched");

    // Only partial matches: the name is free.
    cf.databases = [{ uuid: "p1", name: "fp-app-2" }];
    const free = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-app" });
    assert(!free.isError, free.text);
    assertEqual(posts(cf).length, 1, "created despite the partial match");

    cf.failList = true;
    cf.calls.length = 0;
    const failed = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-other" });
    assert(failed.isError && failed.text === "Cloudflare unavailable, retry", failed.text);
    assertEqual(posts(cf).length, 0, "lookup failure never creates");
    assertEqual(lastActivity(world, "resources.provision").event, "tool.error", "tool.error row");
  });
});

test("provision retry: attached here returns created:false without a POST; attached elsewhere and unattached are refused", async () => {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    await project(world, "tok-a", "other");
    const first = JSON.parse((await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-retry" })).text) as { resource: { id: string } };
    assertEqual(posts(cf).length, 1, "first call creates");
    const again = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-retry" });
    assert(!again.isError, again.text);
    const body = JSON.parse(again.text) as { resource: { id: string; name: string }; created: boolean };
    assertEqual(body.created, false, "created false");
    assertEqual(body.resource.id, first.resource.id, "same resource");
    assertEqual(posts(cf).length, 1, "no second POST");
    const row = lastActivity(world, "resources.provision");
    assertEqual(row.event, "tool.end", "tool.end");
    assert(!("changes" in (JSON.parse(row.payload) as object)), "no changes");
    assertEqual(count(world, "SELECT count(*) AS n FROM project_resources"), 1, "still one row");

    const elsewhere = await world.call("tok-a", "resources.provision", { project: "other", kind: "d1", name: "fp-retry" });
    assert(elsewhere.isError && elsewhere.text.includes('"shop"'), elsewhere.text);

    cf.databases.push({ uuid: "loose-1", name: "fp-loose" });
    const loose = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-loose" });
    assert(loose.isError && loose.text.includes("(id loose-1)") && loose.text.includes("resources.attach"), loose.text);
    assertEqual(posts(cf).length, 1, "no POST for refusals");
    assertEqual(count(world, "SELECT count(*) AS n FROM project_resources"), 1, "never adopted");
  });
});

test("provision race: name taken on create re-runs the lookup; the winner is returned or refused", async () => {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    cf.create = (name) => {
      cf.databases.push({ uuid: "rival-1", name });
      return Response.json({ errors: [{ message: "A database with that name already exists" }] }, { status: 400 });
    };
    const message = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-race" });
    assert(message.isError && message.text.includes("(id rival-1)") && message.text.includes("resources.attach"), `message shape: ${message.text}`);
    assert(!message.text.includes("with that name"), "body not echoed");

    cf.databases = [];
    cf.create = (name) => {
      cf.databases.push({ uuid: "rival-2", name });
      return Response.json({ errors: [] }, { status: 409 });
    };
    const status = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-race-2" });
    assert(status.isError && status.text.includes("(id rival-2)"), `status 409: ${status.text}`);

    // The rival database was attached to this Project meanwhile: idempotent result.
    cf.databases = [];
    cf.beforeCreate = () => {
      world.sqlite.exec(
        `INSERT INTO project_resources (id, org_id, project_id, connection_id, kind, cloudflare_id, created_at)
         SELECT 'pre-1', org_id, id, connection_id, 'd1', 'rival-3', '${NOW}' FROM projects WHERE ${nameIs('shop')}`,
      );
    };
    cf.create = (name) => {
      cf.databases.push({ uuid: "rival-3", name });
      return Response.json({ errors: [] }, { status: 409 });
    };
    const adopted = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-race-3" });
    assert(!adopted.isError && (JSON.parse(adopted.text) as { created: boolean }).created === false, adopted.text);
  });
});

test("provision: a UNIQUE error on insert returns the winner; create OK plus a failed batch gives the attach hint and never deletes", async () => {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    world.afterSeqRead.run = () => {
      world.afterSeqRead.run = null;
      world.sqlite.exec(
        `INSERT INTO project_resources (id, org_id, project_id, connection_id, kind, cloudflare_id, created_at)
         SELECT 'winner-1', org_id, id, connection_id, 'd1', 'new-1', '${NOW}' FROM projects WHERE ${nameIs('shop')}`,
      );
    };
    const unique = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-uniq" });
    assert(!unique.isError, unique.text);
    const body = JSON.parse(unique.text) as { resource: { id: string }; created: boolean };
    assertEqual(body.resource.id, "winner-1", "winner returned");
    assertEqual(body.created, false, "not created by us");

    world.afterSeqRead.run = () => {
      world.afterSeqRead.run = null;
      world.sqlite.exec("DROP TABLE project_resources");
    };
    const failed = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-lost" });
    assert(failed.isError, failed.text);
    assertEqual(failed.text, "Created database fp-lost (id new-2) but could not attach it; run resources.attach", "attach hint");
    assert(cf.calls.every((call) => call.method !== "DELETE"), "no DELETE");
    assertEqual(lastActivity(world, "resources.provision").event, "tool.error", "tool.error row");
  });
});

test("provision free-tier: makes no subscriptions request and no listing beyond the existence check", async () => {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    cf.databases = Array.from({ length: 14 }, (_, i) => ({ uuid: `d${i}`, name: `db-${i}`, file_size: 1000 }));
    const result = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-new" });
    assert(!result.isError, result.text);
    assert(cf.calls.every((call) => !call.path.includes("/subscriptions")), "no subscriptions request");
    assertEqual(cf.calls.filter((call) => call.method === "GET").length, 1, "one existence listing");
  });
});

test("provision free-tier: a Free-limit create error from Cloudflare reads 'Free plan limit reached' and attaches nothing", async () => {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    for (const [status, message] of [
      [400, "You have reached the maximum number of D1 databases for your plan"],
      [403, "Free plan limit exceeded"],
      [422, "Account quota exceeded"],
    ] as [number, string][]) {
      cf.create = () => Response.json({ success: false, errors: [{ code: 7400, message }] }, { status });
      const result = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: `fp-limit-${status}` });
      assert(result.isError && result.text === "Free plan limit reached", `${status}: ${result.text}`);
      assertEqual(lastActivity(world, "resources.provision").event, "tool.error", "tool.error row");
    }
    cf.create = () => Response.json({ success: false, errors: [{ message: "boom" }] }, { status: 400 });
    const other = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-other" });
    assert(other.isError && other.text !== "Free plan limit reached", other.text);
    assertEqual((world.sqlite.prepare("SELECT COUNT(*) AS n FROM project_resources").get() as { n: number }).n, 0, "nothing attached");
  });
});

test("provisionGate refuses paid-only kinds on any input and allows d1", () => {
  for (const bindingType of ["dispatch_namespace", "container", "worker_loader"]) {
    const verdict = provisionGate({ bindingType });
    assert(!verdict.allowed && verdict.reason.includes("Paid only"), bindingType);
  }
  assertEqual(provisionGate({ bindingType: "d1" }).allowed, true, "d1 allowed");
});

const SAMPLE = `// my worker
{
  /* main db */
  "name": "app",
  "d1_databases": [
    { "binding": "DB", "database_name": "fp-main", "database_id": "old-id" }, // keep me
    { "binding": "OTHER", "database_name": "fp-unknown", "database_id": "zzz" }
  ],
  "previews": {
    "d1_databases": [{ "binding": "DB", "database_name": "fp-main", "database_id": "old-preview" }]
  }
}
`;

async function acquireWorld(run: (world: World, cf: ProvisionCf) => Promise<void>, mode: "production" | "preview" = "production"): Promise<void> {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    cf.databases = [{ uuid: "uuid-main", name: "fp-main" }];
    await world.call("tok-a", "projects.create", { name: "shop", mode });
    assert(!(await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "uuid-main" })).isError, "attached");
    await run(world, cf);
  });
}

test("acquire patches JSONC top level keeping comments byte-for-byte, and logs tool.end with counts and no changes", async () => {
  await acquireWorld(async (world, cf) => {
    const result = await world.call("tok-a", "resources.acquire", { project: "shop", config: { path: "wrangler.jsonc", text: SAMPLE } });
    assert(!result.isError, result.text);
    const body = JSON.parse(result.text) as { format: string; path: string; text: string; bindings: { binding: string; cloudflare_id: string | null; action: string }[]; warnings: string[] };
    assertEqual(body.format, "wrangler.jsonc", "format");
    assertEqual(body.text, SAMPLE.replace('"old-id"', '"uuid-main"'), "only the value changed");
    assertEqual(JSON.stringify(body.bindings.map((b) => [b.binding, b.cloudflare_id, b.action])), JSON.stringify([["DB", "uuid-main", "patched"], ["OTHER", null, "missing"]]), "bindings");
    assert(body.warnings.some((warning) => warning.includes("fp-unknown") && warning.includes("resources.provision")), "missing warning suggests provision");
    assert(cf.calls.some((call) => call.method === "GET" && call.path === "/accounts/cfa-a/d1/database/uuid-main"), "name looked up by id");
    const row = lastActivity(world, "resources.acquire");
    assertEqual(row.event, "tool.end", "event");
    assertEqual(row.payload, JSON.stringify({ format: "wrangler.jsonc", patched: 1, missing: 1 }), "payload");
    // A second run is a no-op for that binding.
    const again = JSON.parse((await world.call("tok-a", "resources.acquire", { project: "shop", config: { path: "wrangler.json", text: body.text } })).text) as { text: string; bindings: { action: string }[] };
    assertEqual(again.text, body.text, "idempotent text");
    assertEqual(again.bindings[0]!.action, "unchanged", "unchanged");
  });
});

test("acquire uses the previews block for preview Projects and leaves the top level alone", async () => {
  await acquireWorld(async (world) => {
    const body = JSON.parse((await world.call("tok-a", "resources.acquire", { project: "shop", config: { path: "wrangler.jsonc", text: SAMPLE } })).text) as { text: string; bindings: { binding: string; action: string }[] };
    assertEqual(body.text, SAMPLE.replace('"old-preview"', '"uuid-main"'), "only the previews value changed");
    assertEqual(body.bindings.length, 1, "one previews binding");
    assertEqual(body.bindings[0]!.action, "patched", "patched");
  }, "preview");
});

test("acquire on a preview Project with no previews block lists top-level d1 entries as skipped and leaves the text unchanged", async () => {
  await acquireWorld(async (world) => {
    const text = '{"name":"app","d1_databases":[{"binding":"DB","database_name":"fp-main","database_id":"old"}]}';
    const body = JSON.parse((await world.call("tok-a", "resources.acquire", { project: "shop", config: { path: "wrangler.jsonc", text } })).text) as { text: string; bindings: { binding: string; action: string }[]; warnings: string[] };
    assertEqual(body.text, text, "text unchanged");
    assertEqual(body.bindings.map((b) => `${b.binding}:${b.action}`).join(","), "DB:skipped", "skipped entry");
    assertEqual(body.warnings.join("|"), "Preview Projects bind only the previews block; add a previews block with these bindings", "warning");
  }, "preview");
});

test("acquire: a binding with no attached Resource is missing and the text is untouched", async () => {
  await acquireWorld(async (world) => {
    const text = '{ "d1_databases": [{ "binding": "X", "database_name": "nobody", "database_id": "a" }] }';
    const body = JSON.parse((await world.call("tok-a", "resources.acquire", { project: "shop", config: { path: "wrangler.jsonc", text } })).text) as { text: string; bindings: { action: string }[]; warnings: string[] };
    assertEqual(body.text, text, "unchanged");
    assertEqual(body.bindings[0]!.action, "missing", "missing");
    assertEqual(body.warnings.length, 1, "one warning");
  });
});

test("acquire: wrangler.toml and the cf format return text null; cf lists bindings by name", async () => {
  await acquireWorld(async (world, cf) => {
    cf.calls.length = 0;
    const toml = JSON.parse((await world.call("tok-a", "resources.acquire", { project: "shop", config: { path: "wrangler.toml", text: "name = 'x'" } })).text) as { format: string; text: string | null; warnings: string[] };
    assertEqual(toml.format, "wrangler.toml", "format");
    assertEqual(toml.text, null, "no text");
    assertEqual(toml.warnings[0], "wrangler.toml patching is not supported yet", "warning");
    assertEqual(cf.calls.length, 0, "toml makes no Cloudflare call");

    const source = `const a = bindings.d1({ name: "fp-main" });\nconst b = bindings.d1({ name: 'fp-gone' });`;
    const cfBody = JSON.parse((await world.call("tok-a", "resources.acquire", { project: "shop", config: { path: "app.config.ts", text: source } })).text) as { format: string; text: string | null; bindings: { name: string; cloudflare_id: string | null; action: string }[]; warnings: string[] };
    assertEqual(cfBody.format, "cf", "format");
    assertEqual(cfBody.text, null, "no text");
    assertEqual(JSON.stringify(cfBody.bindings.map((b) => [b.name, b.cloudflare_id, b.action])), JSON.stringify([["fp-main", "uuid-main", "by_name"], ["fp-gone", null, "by_name"]]), "bindings");
    assertEqual(cfBody.warnings.length, 1, "warning only for the unmatched name");
  });
});

test("acquire refuses oversized text, path separators, unknown formats and malformed arguments; all log tool.error", async () => {
  await acquireWorld(async (world) => {
    const cases2: [Record<string, unknown>, string][] = [
      [{ project: "shop", config: { path: "wrangler.jsonc", text: "x".repeat(256 * 1024 + 1) } }, "config.text is larger than 256 KB"],
      [{ project: "shop", config: { path: "../wrangler.jsonc", text: "{}" } }, "config.path must be a file name only, such as wrangler.jsonc"],
      [{ project: "shop", config: { path: "readme.md", text: "hello" } }, "Unrecognized config: expected wrangler.jsonc, wrangler.json or wrangler.toml"],
      [{ project: "shop", config: { path: "wrangler.jsonc", text: "{ not json" } }, "The config file is not valid JSON or JSONC"],
      [{ project: "shop" }, "config is required and must be an object"],
      [{ project: "shop", config: "x" }, "config must be an object"],
      [{ project: "shop", config: { path: "wrangler.jsonc" } }, "config.text is required and must be a string"],
      [{ project: "shop", config: { path: "wrangler.jsonc", text: "{}", extra: 1 } }, "Unknown argument: config.extra"],
      [{ project: "shop", config: { path: "wrangler.jsonc", text: "{}" }, org_id: "org-b" }, "Unknown argument: org_id"],
    ];
    for (const [args, message] of cases2) {
      const before = count(world, "SELECT count(*) AS n FROM activity WHERE tool = 'resources.acquire' AND event = 'tool.error'");
      const result = await world.call("tok-a", "resources.acquire", args);
      assert(result.isError && result.text === message, `${message}: got ${result.text}`);
      assertEqual(count(world, "SELECT count(*) AS n FROM activity WHERE tool = 'resources.acquire' AND event = 'tool.error'"), before + 1, `tool.error for ${message}`);
    }
    const exact = await world.call("tok-a", "resources.acquire", { project: "shop", config: { path: "wrangler.jsonc", text: `{}${" ".repeat(256 * 1024 - 2)}` } });
    assert(!exact.isError, `exactly 256 KB is allowed: ${exact.text}`);
  });
});

// ---- 401 drops the cached token and retries once ----

const D1_QUERY_OK = () => Response.json({ success: true, result: [{ success: true, results: [] }] });

/** Wraps the fetch installed by withCf/withProvisionCf: `intercept` may answer a call first; the token endpoint is counted. */
function interceptFetch(_cf: unknown, intercept: (url: string, method: string) => Response | null): { refreshes: () => number } {
  let refreshes = 0;
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/oauth2/token")) refreshes++;
    return (!url.includes("/oauth2/token") && intercept(url, init?.method ?? "GET")) || inner(input, init);
  }) as typeof fetch;
  return { refreshes: () => refreshes };
}

const REFUSED = "Cloudflare refused the request";

test("d1.report: a 401 on the query drops the cached token and retries once with a fresh one", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    await project(world, "tok-a", "shop");
    await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1" });
    resetCfTokenCache();
    let queries = 0;
    const probe = interceptFetch({}, (url) => (url.endsWith("/d1/database/db-1/query") ? (++queries === 1 ? new Response("{}", { status: 401 }) : D1_QUERY_OK()) : null));
    const result = await world.call("tok-a", "d1.report", { project: "shop", database: "db-1", report: "tables" });
    assert(!result.isError, result.text);
    assertEqual(queries, 2, "query attempts");
    assertEqual(probe.refreshes(), 2, "token refreshes");
  });
});

test("d1.report: 401 twice gives the existing refusal with no third attempt; 403 does not retry", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    await project(world, "tok-a", "shop");
    await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1" });
    for (const [status, attempts] of [[401, 2], [403, 1]] as const) {
      resetCfTokenCache();
      let queries = 0;
      const probe = interceptFetch({}, (url) => (url.endsWith("/d1/database/db-1/query") ? (queries++, new Response("{}", { status })) : null));
      const result = await world.call("tok-a", "d1.report", { project: "shop", database: "db-1", report: "tables" });
      assert(result.isError && result.text === REFUSED, `${status}: ${result.text}`);
      assertEqual(queries, attempts, `query attempts on ${status}`);
      assertEqual(probe.refreshes(), attempts, `token refreshes on ${status}`);
      assertEqual(lastActivity(world, "d1.report").event, "tool.error", "tool.error row");
    }
  });
});

test("d1.report: a 401 on the name lookup retries once", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    await project(world, "tok-a", "shop");
    await world.call("tok-a", "resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1" });
    resetCfTokenCache();
    let lookups = 0;
    const probe = interceptFetch({}, (url) => {
      if (url.includes("?name=main")) return ++lookups === 1 ? new Response("{}", { status: 401 }) : null;
      return url.endsWith("/d1/database/db-1/query") ? D1_QUERY_OK() : null;
    });
    const result = await world.call("tok-a", "d1.report", { project: "shop", database: "main", report: "tables" });
    assert(!result.isError, result.text);
    assertEqual(lookups, 2, "lookups");
    assertEqual(probe.refreshes(), 2, "token refreshes");
  });
});

test("resources.discover and resources.attach: 401 then 200 retries once; 401 twice refuses; 403 does not retry", async () => {
  const world = await twoWorlds();
  await withCf(world, async () => {
    await project(world, "tok-a", "shop");
    const denied = "Cloudflare denied access to this account's databases";
    const tools: [string, Record<string, unknown>, (url: string) => boolean][] = [
      ["resources.discover", { project: "shop", kind: "d1" }, (url) => url.endsWith("?per_page=100")],
      ["resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-2" }, (url) => url.endsWith("/d1/database/db-2")],
    ];
    for (const [tool, args, matches] of tools) {
      for (const [statuses, expectError, attempts] of [[[401, 200], false, 2], [[401, 401], true, 2], [[403], true, 1]] as const) {
        resetCfTokenCache();
        world.sqlite.exec("DELETE FROM project_resources");
        let seen = 0;
        const probe = interceptFetch({}, (url) => {
          if (!matches(url)) return null;
          const status = statuses[seen++];
          return status === undefined || status === 200 ? null : new Response("{}", { status });
        });
        const result = await world.call("tok-a", tool, args);
        assertEqual(result.isError, expectError, `${tool} ${statuses.join(",")}: ${result.text}`);
        if (expectError) assertEqual(result.text, denied, `${tool} message`);
        assertEqual(probe.refreshes(), attempts, `${tool} ${statuses.join(",")} token refreshes`);
      }
    }
  });
});

test("provision: a 401 on the create POST retries through the existence check, never a blind second POST", async () => {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    let creates = 0;
    cf.create = (name) => {
      creates++;
      if (creates === 1) {
        // The database was created, but the response was a 401: the retry must find it, not POST again.
        cf.databases.push({ uuid: "new-1", name });
        return new Response("{}", { status: 401 });
      }
      return Response.json({ success: true, result: { uuid: "x", name } });
    };
    const probe = interceptFetch(cf, () => null);
    const result = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-gate" });
    assertEqual(posts(cf).length, 1, "one POST in total");
    assertEqual(probe.refreshes(), 2, "token refreshes");
    assert(result.isError && result.text.includes("already exists (id new-1)"), result.text);
  });
});

test("provision: 401 then 200 succeeds with two refreshes; 401 twice refuses with no third attempt; 403 does not retry", async () => {
  const noWrite = "This Cloudflare connection cannot create databases; reconnect and approve D1 write";
  for (const [statuses, ok, attempts] of [[[401, 200], true, 2], [[401, 401], false, 2], [[403], false, 1]] as const) {
    const world = await twoWorlds();
    await withProvisionCf(world, async (cf) => {
      await project(world, "tok-a", "shop");
      const ok200 = cf.create;
      let seen = 0;
      cf.create = (name) => {
        const status = statuses[seen++];
        return status === undefined || status === 200 ? ok200(name) : new Response("{}", { status });
      };
      const probe = interceptFetch(cf, () => null);
      const result = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-gate" });
      assertEqual(!result.isError, ok, `${statuses.join(",")}: ${result.text}`);
      if (!ok) assertEqual(result.text, noWrite, "refusal message");
      assertEqual(probe.refreshes(), attempts, `${statuses.join(",")} token refreshes`);
      assertEqual(posts(cf).length, attempts, `${statuses.join(",")} POSTs`);
    });
  }
});

test("provision: a 401 on the existence listing retries once", async () => {
  const world = await twoWorlds();
  await withProvisionCf(world, async (cf) => {
    await project(world, "tok-a", "shop");
    let lists = 0;
    const probe = interceptFetch(cf, (url, method) => (method === "GET" && url.includes("/d1/database?name=") && ++lists === 1 ? new Response("{}", { status: 401 }) : null));
    const result = await world.call("tok-a", "resources.provision", { project: "shop", kind: "d1", name: "fp-gate" });
    assert(!result.isError, result.text);
    assertEqual(probe.refreshes(), 2, "token refreshes");
    assertEqual(posts(cf).length, 1, "one POST");
  });
});

test("acquire: a 401 on the attached-database check retries once", async () => {
  await acquireWorld(async (world) => {
    resetCfTokenCache();
    let seen = 0;
    const probe = interceptFetch({}, (url) => (/\/d1\/database\/[^/?]+$/.test(url) && ++seen === 1 ? new Response("{}", { status: 401 }) : null));
    const result = await world.call("tok-a", "resources.acquire", { project: "shop", config: { path: "wrangler.jsonc", text: "{}" } });
    assert(!result.isError, result.text);
    assertEqual(probe.refreshes(), 2, "token refreshes");
    assert(seen >= 2, `check ran twice (${seen})`);
  });
});

// ---- previews.list and previews.delete ----

type FakePreview = { id: string; name: string; slug?: string; urls?: unknown; created_on?: string };
type PreviewCf = { calls: { method: string; path: string }[]; previews: FakePreview[]; pageSize: number; deleteStatus: number };

const CF_ACCOUNT_HEX = "a".repeat(32);
const PREVIEW_BASE = `/accounts/${CF_ACCOUNT_HEX}/workers/workers/shop-worker/previews`;

async function previewWorld(run: (world: World, cf: PreviewCf) => Promise<void>, primaryScript: string | null = "shop-worker", mode: "production" | "preview" = "preview"): Promise<void> {
  const world = await twoWorlds();
  await withCf(world, async () => {
    world.sqlite.exec(`UPDATE cf_connections SET scopes = 'workers-scripts.edit', cf_account_id = '${CF_ACCOUNT_HEX}' WHERE id = 'conn-a'`);
    await world.call("tok-a", "projects.create", { name: "shop", mode, ...(primaryScript ? { primary_script: primaryScript } : {}) });
    const cf: PreviewCf = { calls: [], previews: [], pageSize: 100, deleteStatus: 200 };
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/oauth2/token")) return inner(input, init);
      const method = init?.method ?? "GET";
      const path = url.replace("https://api.cloudflare.com./client/v4", "").replace("https://api.cloudflare.com/client/v4", "");
      cf.calls.push({ method, path });
      if (method === "GET" && (path === PREVIEW_BASE || path.startsWith(`${PREVIEW_BASE}?`))) {
        const query = new URLSearchParams(path.split("?")[1] ?? "");
        const page = Number(query.get("page") ?? 1);
        const slice = cf.previews.slice((page - 1) * cf.pageSize, page * cf.pageSize);
        return Response.json({
          success: true,
          result: slice,
          result_info: { page, per_page: cf.pageSize, total_count: cf.previews.length, total_pages: Math.ceil(cf.previews.length / cf.pageSize) },
        });
      }
      if (method === "DELETE" && path.startsWith(`${PREVIEW_BASE}/`)) return new Response('{"secret":"cf body"}', { status: cf.deleteStatus });
      return new Response("{}", { status: 500 });
    }) as unknown as typeof fetch;
    try {
      await run(world, cf);
    } finally {
      globalThis.fetch = inner;
    }
  });
}

function insertPreviewRow(world: World, id: string, projectId: string, name: string, cloudflareId: string | null, orgId = "org-a", connectionId = "conn-a", worker = "shop-worker"): void {
  world.sqlite
    .prepare(
      "INSERT INTO project_previews (id, org_id, project_id, connection_id, worker, name, cloudflare_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(id, orgId, projectId, connectionId, worker, name, cloudflareId, NOW, NOW);
}
const projectId = (world: World, name: string) => (world.sqlite.prepare(`SELECT id FROM projects WHERE ${nameIs(name)}`).get() as { id: string }).id;
const SCOPE_TEXT = "This Cloudflare connection cannot deploy Workers; reconnect and approve Workers Edit";

test("previews tools are advertised with exact input shapes and no org parameter", () => {
  const list = toolDefinitions.find((tool) => tool.name === "previews.list")!;
  const remove = toolDefinitions.find((tool) => tool.name === "previews.delete")!;
  assertEqual(JSON.stringify(list.inputSchema), JSON.stringify({ type: "object", properties: { project: { type: "string", minLength: 1 } }, required: ["project"], additionalProperties: false }), "list schema");
  assertEqual(
    JSON.stringify(remove.inputSchema),
    JSON.stringify({ type: "object", properties: { project: { type: "string", minLength: 1 }, preview: { type: "string", minLength: 1 } }, required: ["project", "preview"], additionalProperties: false }),
    "delete schema",
  );
});

test("previews tools: another org's Project is not found and no Cloudflare call is made", async () => {
  await previewWorld(async (world, cf) => {
    const id = projectId(world, "shop");
    for (const [tool, args] of [["previews.list", { project: id }], ["previews.delete", { project: id, preview: "pr-1" }]] as const) {
      const result = await world.call("tok-b", tool, args);
      assert(result.isError && result.text === "Project not found", result.text);
    }
    assertEqual(cf.calls.length, 0, "no Cloudflare call");
  });
});

test("previews tools: a Project with no Worker is refused before any Cloudflare call", async () => {
  await previewWorld(async (world, cf) => {
    for (const [tool, args] of [["previews.list", { project: "shop" }], ["previews.delete", { project: "shop", preview: "pr-1" }]] as const) {
      const result = await world.call("tok-a", tool, args);
      assert(result.isError && result.text === "This Project has no Worker; recreate it with primary_script", result.text);
      assertEqual(lastActivity(world, tool).event, "tool.error", `${tool} activity`);
    }
    assertEqual(cf.calls.length, 0, "no Cloudflare call");
  }, null);
});

test("previews.delete refuses an unmanaged preview and another Project's preview with no DELETE", async () => {
  await previewWorld(async (world, cf) => {
    const other = await project(world, "tok-a", "other");
    insertPreviewRow(world, "row-other", other, "theirs", "cf-theirs");
    for (const name of ["mcp-gate", "theirs"]) {
      const result = await world.call("tok-a", "previews.delete", { project: "shop", preview: name });
      assert(result.isError && result.text === `Preview ${name} exists and is not managed by this Project`, result.text);
    }
    assertEqual(cf.calls.length, 0, "no Cloudflare call");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_previews"), 1, "other row kept");
    assertEqual(lastActivity(world, "previews.delete").event, "tool.error", "tool.error");
  });
});

test("previews.delete succeeds: DELETE by cloudflare_id, row gone, one delete change logged", async () => {
  await previewWorld(async (world, cf) => {
    insertPreviewRow(world, "row-1", projectId(world, "shop"), "pr-1", "cf-1");
    const result = await world.call("tok-a", "previews.delete", { project: "shop", preview: "pr-1" });
    assert(!result.isError, result.text);
    assertEqual(result.text, JSON.stringify({ deleted: true, existed: true }), "result");
    assertEqual(JSON.stringify(cf.calls), JSON.stringify([{ method: "DELETE", path: `${PREVIEW_BASE}/cf-1` }]), "one DELETE");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_previews"), 0, "row deleted");
    const row = lastActivity(world, "previews.delete");
    assertEqual(row.event, "tool.end", "event");
    assertEqual(row.payload, JSON.stringify({ changes: [{ kind: "preview", id: "row-1", op: "delete" }] }), "payload");
  });
});

test("previews.delete: Cloudflare 404 gives existed: false and still drops the row", async () => {
  await previewWorld(async (world, cf) => {
    cf.deleteStatus = 404;
    insertPreviewRow(world, "row-1", projectId(world, "shop"), "pr-1", "cf-1");
    const result = await world.call("tok-a", "previews.delete", { project: "shop", preview: "pr-1" });
    assertEqual(result.text, JSON.stringify({ deleted: true, existed: false }), "result");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_previews"), 0, "row deleted");
    assert(lastActivity(world, "previews.delete").payload.includes('"op":"delete"'), "delete change logged");
  });
});

test("previews.delete: a row with no cloudflare_id was never deployed, so nothing is deleted in Cloudflare", async () => {
  await previewWorld(async (world, cf) => {
    insertPreviewRow(world, "row-1", projectId(world, "shop"), "pr-1", null);
    const result = await world.call("tok-a", "previews.delete", { project: "shop", preview: "pr-1" });
    assertEqual(result.text, JSON.stringify({ deleted: true, existed: false, record_only: true }), "result");
    assertEqual(cf.calls.length, 0, "no Cloudflare call");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_previews"), 0, "row deleted");
    assertEqual(lastActivity(world, "previews.delete").summary, "Removed record for preview pr-1; nothing was deployed", "summary");
  });
});

test("previews.delete: a 401 mid-step retries once without duplicating a successful DELETE", async () => {
  await previewWorld(async (world, cf) => {
    insertPreviewRow(world, "row-1", projectId(world, "shop"), "pr-1", "cf-1");
    let deletes = 0;
    const probe = interceptFetch(cf, (_url, method) => (method === "DELETE" && ++deletes === 1 ? new Response("{}", { status: 401 }) : null));
    const result = await world.call("tok-a", "previews.delete", { project: "shop", preview: "pr-1" });
    assert(!result.isError, result.text);
    assertEqual(probe.refreshes(), 2, "token refreshes");
    assertEqual(deletes, 2, "401 attempt plus one retry");
    assertEqual(cf.calls.filter((call) => call.method === "DELETE").length, 1, "one DELETE reached Cloudflare after the 401");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM activity WHERE tool = 'previews.delete' AND event = 'tool.end'"), 1, "one activity row");
  });
});

test("previews tools: missing scope and Cloudflare 403 give the same refusal, with no Cloudflare body", async () => {
  await previewWorld(async (world, cf) => {
    insertPreviewRow(world, "row-1", projectId(world, "shop"), "pr-1", "cf-1");
    world.sqlite.exec("UPDATE cf_connections SET scopes = 'd1.read'");
    for (const [tool, args] of [["previews.list", { project: "shop" }], ["previews.delete", { project: "shop", preview: "pr-1" }]] as const) {
      const result = await world.call("tok-a", tool, args);
      assert(result.isError && result.text === SCOPE_TEXT, result.text);
    }
    assertEqual(cf.calls.length, 0, "no Cloudflare call without the scope");
    world.sqlite.exec("UPDATE cf_connections SET scopes = 'workers-scripts.edit'");
    interceptFetch(cf, (url) => (url.includes("/workers/workers/") ? new Response('{"secret":"cf body"}', { status: 403 }) : null));
    for (const [tool, args] of [["previews.list", { project: "shop" }], ["previews.delete", { project: "shop", preview: "pr-1" }]] as const) {
      const result = await world.call("tok-a", tool, args);
      assert(result.isError && result.text === SCOPE_TEXT, result.text);
    }
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_previews"), 1, "row kept after 403");
  });
});

test("previews.list marks managed from this Project's rows only, returns Cloudflare's fields and logs no changes", async () => {
  await previewWorld(async (world, cf) => {
    const other = await project(world, "tok-a", "other");
    insertPreviewRow(world, "row-1", projectId(world, "shop"), "pr-1", "cf-1");
    insertPreviewRow(world, "row-2", other, "theirs", "cf-2");
    cf.previews = [
      { id: "cf-1", name: "pr-1", slug: "pr-1", urls: [{ href: "https://pr-1-shop-worker.example.workers.dev" }], created_on: "2026-02-01T00:00:00Z" },
      { id: "cf-2", name: "theirs", slug: "theirs", urls: ["https://theirs-shop-worker.example.workers.dev"], created_on: "2026-02-02T00:00:00Z" },
      { id: "cf-3", name: "mcp-gate", slug: "mcp-gate", urls: ["http://insecure.example.com"], created_on: "2026-02-03T00:00:00Z" },
    ];
    const result = await world.call("tok-a", "previews.list", { project: "shop" });
    assert(!result.isError, result.text);
    const body = JSON.parse(result.text) as { previews: Record<string, unknown>[] };
    assertEqual(
      JSON.stringify(body.previews),
      JSON.stringify([
        { id: "cf-1", name: "pr-1", slug: "pr-1", url: "https://pr-1-shop-worker.example.workers.dev/", created_on: "2026-02-01T00:00:00Z", managed: true },
        { id: "cf-2", name: "theirs", slug: "theirs", url: "https://theirs-shop-worker.example.workers.dev/", created_on: "2026-02-02T00:00:00Z", managed: false },
        { id: "cf-3", name: "mcp-gate", slug: "mcp-gate", url: null, created_on: "2026-02-03T00:00:00Z", managed: false },
      ]),
      "previews",
    );
    const row = lastActivity(world, "previews.list");
    assertEqual(row.event, "tool.end", "event");
    assert(!row.payload.includes("changes"), "no changes");
  });
});

test("previews.list makes one fresh GET per page and follows result_info paging", async () => {
  await previewWorld(async (world, cf) => {
    cf.pageSize = 2;
    cf.previews = ["a", "b", "c", "d", "e"].map((name) => ({ id: `cf-${name}`, name, slug: name, urls: [], created_on: NOW }));
    const first = JSON.parse((await world.call("tok-a", "previews.list", { project: "shop" })).text) as { previews: { name: string }[] };
    assertEqual(first.previews.map((preview) => preview.name).join(","), "a,b,c,d,e", "all pages");
    assertEqual(cf.calls.length, 3, "three pages, three GETs");
    assert(cf.calls.every((call) => call.method === "GET"), "only GET");
    await world.call("tok-a", "previews.list", { project: "shop" });
    assertEqual(cf.calls.length, 6, "a second call is fresh, not cached");
  });
});

// ---- workers.update_from_artifact ----

type DeployCf = {
  calls: { method: string; path: string; body: string | null }[];
  previews: FakePreview[];
  workerExists: boolean;
  urls: unknown;
  deployments: number;
  forms: FormData[];
  /** Overrides the deployment POST reply when set. */
  uploadReply: { status: number; body: unknown } | null;
};

const DEPLOY_TOOL = "workers.update_from_artifact";
const b64 = (value: string) => btoa(value);
const DB_ID = "db-1";

function goodArtifact(overrides: Record<string, unknown> = {}, config: Record<string, unknown> = {}): Record<string, unknown> {
  const text = JSON.stringify({
    name: "shop-worker",
    compatibility_date: "2026-01-01",
    previews: { d1_databases: [{ binding: "DB", database_name: "main", database_id: DB_ID }] },
    ...config,
  });
  return { config: { path: "wrangler.jsonc", text }, main_module: "index.js", modules: [{ name: "index.js", type: "esm", content_b64: b64("export default {}") }], ...overrides };
}

async function deployWorld(run: (world: World, cf: DeployCf) => Promise<void>, primaryScript: string | null = "shop-worker", mode: "production" | "preview" = "preview"): Promise<void> {
  await previewWorld(async (world) => {
    world.sqlite.exec(`INSERT INTO project_resources (id, org_id, project_id, connection_id, kind, cloudflare_id, label, created_at) VALUES ('res-1', 'org-a', '${projectId(world, "shop")}', 'conn-a', 'd1', '${DB_ID}', NULL, '${NOW}')`);
    const cf: DeployCf = { calls: [], previews: [], workerExists: true, urls: undefined, deployments: 0, forms: [], uploadReply: null };
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/oauth2/token")) return inner(input, init);
      const method = init?.method ?? "GET";
      const path = url.replace("https://api.cloudflare.com./client/v4", "");
      const body = typeof init?.body === "string" ? init.body : null;
      cf.calls.push({ method, path, body });
      const worker = `/accounts/${CF_ACCOUNT_HEX}/workers/workers/shop-worker`;
      if (method === "GET" && path === worker) return cf.workerExists ? Response.json({ success: true, result: { id: "w" } }) : Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 });
      if (method === "GET" && path === PREVIEW_BASE) return Response.json({ success: true, result: cf.previews });
      if (method === "GET" && path.startsWith(`${PREVIEW_BASE}/`)) {
        const found = cf.previews.find((preview) => preview.name === decodeURIComponent(path.slice(PREVIEW_BASE.length + 1)));
        return found ? Response.json({ success: true, result: found }) : Response.json({ success: false, errors: [{ code: 10025, message: "secret" }] }, { status: 200 });
      }
      if (method === "POST" && path === PREVIEW_BASE) {
        const made: FakePreview = { id: `cf-${cf.previews.length + 1}`, name: (JSON.parse(body!) as { name: string }).name, slug: "slug-x", urls: cf.urls ?? ["https://cf-chosen.example.workers.dev"] };
        cf.previews.push(made);
        return Response.json({ success: true, result: made });
      }
      if (method === "POST" && path.endsWith("/deployments")) {
        cf.deployments++;
        if (cf.uploadReply) return Response.json(cf.uploadReply.body, { status: cf.uploadReply.status });
        if (init?.body instanceof FormData) cf.forms.push(init.body);
        return Response.json({ success: true, result: { id: `dep-${cf.deployments}` } });
      }
      if (method === "DELETE" && path.startsWith(`${PREVIEW_BASE}/`)) return Response.json({ success: true });
      return new Response("{}", { status: 500 });
    }) as unknown as typeof fetch;
    try {
      await run(world, cf);
    } finally {
      globalThis.fetch = inner;
    }
  }, primaryScript, mode);
}
const creates = (cf: DeployCf) => cf.calls.filter((call) => call.method === "POST" && call.path === PREVIEW_BASE).length;
const writesOf = (cf: DeployCf) => cf.calls.filter((call) => call.method !== "GET");
const deploy = (world: World, args: Record<string, unknown> = {}) => world.call("tok-a", DEPLOY_TOOL, { project: "shop", preview: "pr-1", artifact: goodArtifact(), ...args });

test("workers.update_from_artifact is advertised with typed schemas and additionalProperties false at every level", () => {
  const tool = toolDefinitions.find((entry) => entry.name === DEPLOY_TOOL)!;
  const walk = (schema: any, path: string): void => {
    if (schema.type === "object") {
      assertEqual(schema.additionalProperties, false, `${path} additionalProperties`);
      for (const [key, child] of Object.entries(schema.properties)) walk(child, `${path}.${key}`);
      for (const key of schema.required ?? []) assert(key in schema.properties, `${path} required ${key}`);
    }
    if (schema.type === "array") walk(schema.items, `${path}[]`);
  };
  walk(tool.inputSchema, "input");
  const input = tool.inputSchema as any;
  assertEqual(input.required.join(","), "project,preview,artifact", "required");
  assertEqual(input.properties.message.maxLength, 200, "message cap");
  assertEqual(input.properties.artifact.properties.modules.items.properties.type.enum.length, 6, "module types");
  assert(!("org" in input.properties) && !("org_id" in input.properties), "no org parameter");
});

test("deploy: another org's Project is not found and no Cloudflare call is made", async () => {
  await deployWorld(async (world, cf) => {
    const result = await world.call("tok-b", DEPLOY_TOOL, { project: projectId(world, "shop"), preview: "pr-1", artifact: goodArtifact() });
    assert(result.isError && result.text === "Project not found", result.text);
    assertEqual(cf.calls.length, 0, "no Cloudflare call");
  });
});

test("deploy: a Project with no Worker is refused before any Cloudflare call", async () => {
  await deployWorld(async (world, cf) => {
    const result = await deploy(world);
    assert(result.isError && result.text === "This Project has no Worker; recreate it with primary_script", result.text);
    assertEqual(cf.calls.length, 0, "no Cloudflare call");
  }, null);
});

test("deploy: bad names and long messages are refused with no fetch", async () => {
  await deployWorld(async (world, cf) => {
    for (const name of ["Pr-1", "a/b", "pr-1-", "a".repeat(52)]) {
      const result = await deploy(world, { preview: name });
      assert(result.isError && result.text.startsWith("preview must be lowercase letters, digits and dashes, at most 51 characters"), `${name}: ${result.text}`);
    }
    const long = await deploy(world, { message: "m".repeat(201) });
    assert(long.isError, "long message refused");
    assertEqual(cf.calls.length, 0, "no fetch");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_previews"), 0, "no row claimed");
  });
});

test("deploy: a row claimed by another Project is refused with that Project's name and no write", async () => {
  await deployWorld(async (world, cf) => {
    const other = await project(world, "tok-a", "other");
    insertPreviewRow(world, "row-other", other, "pr-1", "cf-9");
    const result = await deploy(world);
    assert(result.isError && result.text === "Preview pr-1 is managed by Project other", result.text);
    assertEqual(cf.calls.length, 0, "no Cloudflare call");
  });
});

test("deploy: a slug held by another preview name is refused with no create POST", async () => {
  await deployWorld(async (world, cf) => {
    cf.previews = [{ id: "cf-gate", name: "PR/1", slug: "pr-1" }];
    const result = await deploy(world);
    assert(result.isError && result.text === "Preview slug pr-1 is held by preview PR/1", result.text);
    assertEqual(writesOf(cf).length, 0, "no write");
  });
});

test("deploy: the same name twice creates once, returns created false and the same id; activity op create then update", async () => {
  await deployWorld(async (world, cf) => {
    const first = await deploy(world, { message: "hello" });
    assert(!first.isError, first.text);
    const one = JSON.parse(first.text) as { preview: { id: string; name: string; slug: string; url: string }; deployment_id: string; created: boolean; warnings: string[] };
    assertEqual(one.created, true, "created");
    assertEqual(one.deployment_id, "dep-1", "deployment id");
    const second = JSON.parse((await deploy(world)).text) as typeof one;
    assertEqual(second.created, false, "created false");
    assertEqual(second.preview.id, one.preview.id, "same id");
    assertEqual(creates(cf), 1, "one create POST");
    assertEqual(cf.deployments, 2, "two deployments");
    const rows = world.sqlite.prepare("SELECT payload FROM activity WHERE tool = ? AND event = 'tool.end' ORDER BY seq").all(DEPLOY_TOOL) as { payload: string }[];
    assertEqual(rows.length, 2, "one activity row per success");
    const rowId = (world.sqlite.prepare("SELECT id FROM project_previews").get() as { id: string }).id;
    assertEqual(rows[0]!.payload, JSON.stringify({ changes: [{ kind: "preview", id: rowId, op: "create" }], deployment_id: "dep-1" }), "create payload");
    assertEqual(rows[1]!.payload, JSON.stringify({ changes: [{ kind: "preview", id: rowId, op: "update" }], deployment_id: "dep-2" }), "update payload");
    const stored = world.sqlite.prepare("SELECT cloudflare_id, url, last_deployment_id FROM project_previews").get() as Record<string, string>;
    assertEqual(stored.cloudflare_id, one.preview.id, "row cloudflare_id");
    assertEqual(stored.last_deployment_id, "dep-2", "row deployment");
  });
});

test("deploy: request sequence, metadata and multipart parts", async () => {
  await deployWorld(async (world, cf) => {
    const result = await deploy(world, { message: "hello", artifact: goodArtifact({ modules: [{ name: "index.js", type: "esm", content_b64: b64("export default {}") }, { name: "lib/a.txt", type: "text", content_b64: b64("hi") }] }, {}) });
    assert(!result.isError, result.text);
    const worker = `/accounts/${CF_ACCOUNT_HEX}/workers/workers/shop-worker`;
    assertEqual(
      cf.calls.map((call) => `${call.method} ${call.path}`).join("\n"),
      [`GET ${worker}`, `GET ${PREVIEW_BASE}/pr-1`, `GET ${PREVIEW_BASE}`, `POST ${PREVIEW_BASE}`, `POST ${PREVIEW_BASE}/cf-1/deployments`].join("\n"),
      "sequence",
    );
    assertEqual(cf.calls[3]!.body, JSON.stringify({ name: "pr-1" }), "create body");
    const form = cf.forms[0]!;
    const metadata = JSON.parse(await (form.get("metadata") as unknown as Blob).text()) as Record<string, unknown>;
    assertEqual(metadata.main_module, "index.js", "main_module");
    assertEqual(metadata.compatibility_date, "2026-01-01", "compatibility_date");
    assertEqual(JSON.stringify(metadata.d1_databases), JSON.stringify([{ binding: "DB", database_name: "main", database_id: DB_ID }]), "d1");
    assertEqual(JSON.stringify(metadata.annotations), JSON.stringify({ "workers/message": "hello" }), "annotation");
    const files = form.getAll("files") as unknown as File[];
    assertEqual(files.map((file) => file.name).join(","), "index.js,lib/a.txt", "file parts");
    assertEqual(await files[1]!.text(), "hi", "decoded content");
  });
});

test("deploy: validation failures refuse with no Cloudflare write and cap at five problems", async () => {
  await deployWorld(async (world, cf) => {
    const noDb = { previews: { d1_databases: [{ binding: "DB", database_name: "main" }] } };
    const cases: [string, Record<string, unknown>][] = [
      ["missing previews", goodArtifact({}, { previews: undefined })],
      ["missing database_id", goodArtifact({}, noDb)],
      ["unattached id", goodArtifact({}, { previews: { d1_databases: [{ binding: "DB", database_name: "x", database_id: "other-db" }] } })],
      ["toml", goodArtifact({ config: { path: "wrangler.toml", text: "name = 'x'" } })],
      ["wrong name", goodArtifact({}, { name: "other" })],
      ["missing main_module", goodArtifact({ main_module: "nope.js" })],
      ["dotdot", goodArtifact({ modules: [{ name: "../x.js", type: "esm", content_b64: "" }], main_module: "../x.js" })],
      ["oversized", goodArtifact({ modules: [{ name: "index.js", type: "esm", content_b64: "A".repeat(4_400_000) }] })],
      ["paid-only", goodArtifact({}, { dispatch_namespaces: [{ binding: "D", namespace: "n" }] })],
    ];
    for (const [label, artifact] of cases) {
      const result = await deploy(world, { artifact });
      assert(result.isError && result.text.startsWith("Artifact refused: "), `${label}: ${result.text}`);
    }
    const many = await deploy(world, { artifact: { config: { path: "wrangler.toml", text: "" }, main_module: 1, modules: Array.from({ length: 10 }, () => ({ name: "../x", type: "bad", content_b64: "!" })) } });
    assert(many.isError, "many refused");
    assert(many.text.slice("Artifact refused: ".length).split("; ").length <= 5, `capped: ${many.text}`);
    assertEqual(cf.calls.length, 0, "no Cloudflare call at all");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_previews"), 0, "no row claimed");
  });
});

for (const mode of ["preview", "production"] as const) {
  test(`deploy: a missing parent Worker is refused with no create and no deploy (${mode} mode)`, async () => {
    await deployWorld(async (world, cf) => {
      cf.workerExists = false;
      const result = await deploy(world);
      assert(result.isError && result.text === "Worker shop-worker not found; deploy it once with wrangler first", result.text);
      assertEqual(cf.calls.length, 1, "only the parent GET");
      assertEqual(writesOf(cf).length, 0, "no write");
    }, "shop-worker", mode);
  });
}

test("deploy: a refused mcp-gate deploy leaves no row, and delete mcp-gate is still not managed", async () => {
  await deployWorld(async (world, cf) => {
    cf.previews = [{ id: "cf-gate", name: "mcp-gate", slug: "mcp-gate" }];
    const result = await deploy(world, { preview: "mcp-gate" });
    assert(result.isError && result.text === "Preview mcp-gate exists and is not managed by this Project", result.text);
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_previews"), 0, "no claim row left");
    const removed = await world.call("tok-a", "previews.delete", { project: "shop", preview: "mcp-gate" });
    assert(removed.isError && removed.text === "Preview mcp-gate exists and is not managed by this Project", removed.text);
    assert(!cf.calls.some((call) => call.method === "DELETE"), "no DELETE");
  });
});

test("deploy: a refusal keeps a null-id row that existed before the call", async () => {
  await deployWorld(async (world, cf) => {
    cf.previews = [{ id: "cf-gate", name: "pr-1", slug: "pr-1" }];
    insertPreviewRow(world, "row-old", projectId(world, "shop"), "pr-1", null);
    const result = await deploy(world);
    assert(result.isError && result.text.endsWith("is not managed by this Project"), result.text);
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_previews WHERE id = 'row-old'"), 1, "row kept");
  });
});

test("deploy: create OK then upload 500 leaves a managed preview; retry makes no second create; delete calls DELETE", async () => {
  await deployWorld(async (world, cf) => {
    cf.uploadReply = { status: 500, body: { success: false } };
    const failed = await deploy(world);
    assert(failed.isError && failed.text === "Cloudflare unavailable, retry", failed.text);
    const row = world.sqlite.prepare("SELECT id, cloudflare_id, url FROM project_previews").get() as { id: string; cloudflare_id: string | null; url: string | null };
    assertEqual(row.cloudflare_id, "cf-1", "row stamped");
    assert(opened("project_previews.url", row.url) === "https://cf-chosen.example.workers.dev/", `url stamped: ${row.url}`);
    const errorRow = lastActivity(world, DEPLOY_TOOL);
    assertEqual(errorRow.event, "tool.error", "tool.error row");
    assertEqual(errorRow.payload, JSON.stringify({ changes: [{ kind: "preview", id: row.id, op: "create" }] }), "error row carries create change");
    cf.uploadReply = null;
    const retry = await deploy(world);
    assert(!retry.isError, retry.text);
    assertEqual(creates(cf), 1, "no second create POST");
    assertEqual(JSON.parse(retry.text).created, false, "retry is an update");
    const removed = await world.call("tok-a", "previews.delete", { project: "shop", preview: "pr-1" });
    assertEqual(removed.text, JSON.stringify({ deleted: true, existed: true }), "delete result");
    assert(cf.calls.some((call) => call.method === "DELETE" && call.path === `${PREVIEW_BASE}/cf-1`), "DELETE called");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_previews"), 0, "row gone");
  });
});

test("deploy: upload 400 reads as a rejected bundle with ids removed, and logs only status and codes", async () => {
  await deployWorld(async (world, cf) => {
    const logged: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => void logged.push(args);
    try {
      cf.uploadReply = { status: 400, body: { success: false, errors: [{ code: 10021, message: "Uncaught SyntaxError\n  at 0f3a0f3a0f3a0f3a0f3a0f3a0f3a0f3a and 123e4567-e89b-12d3-a456-426614174000" }] } };
      const result = await deploy(world);
      assertEqual(result.text, "Cloudflare rejected the bundle: Uncaught SyntaxError at … and …", "reason");
      assert(!/[0-9a-f]{32}/.test(result.text), "no hex id");
    } finally {
      console.error = originalError;
    }
    const rejected = logged.find((args) => args[0] === "preview_upload_rejected");
    assert(rejected !== undefined, "logged");
    assertEqual(JSON.stringify(rejected), JSON.stringify(["preview_upload_rejected", 400, "[10021]"]), "log is status and codes only");
    assert(!JSON.stringify(logged).includes("SyntaxError"), "message not logged");
  });
});

test("deploy: an over-long upload rejection reason is cut to 160 characters", async () => {
  await deployWorld(async (world, cf) => {
    cf.uploadReply = { status: 422, body: { errors: [{ code: 1, message: "x".repeat(500) }] } };
    const result = await deploy(world);
    assertEqual(result.text, `Cloudflare rejected the bundle: ${"x".repeat(160)}`, "cut");
  });
});

test("deploy: upload 429 stays Cloudflare unavailable", async () => {
  await deployWorld(async (world, cf) => {
    cf.uploadReply = { status: 429, body: { errors: [{ code: 971, message: "slow down" }] } };
    const result = await deploy(world);
    assertEqual(result.text, "Cloudflare unavailable, retry", "429");
  });
});

test("deploy: no /workers/scripts call and no POST /workers/workers is ever made", async () => {
  await deployWorld(async (world, cf) => {
    await deploy(world);
    await deploy(world, { preview: "pr-2" });
    cf.workerExists = false;
    await deploy(world, { preview: "pr-3" });
    assert(cf.calls.every((call) => !call.path.includes("/workers/scripts")), "no scripts path");
    assert(cf.calls.every((call) => !(call.method === "POST" && call.path.endsWith("/workers/workers"))), "no worker create");
    assert(cf.calls.every((call) => call.path.startsWith(`/accounts/${CF_ACCOUNT_HEX}/workers/workers/shop-worker`)), "only the parent Worker's paths");
  });
});

test("deploy: a 401 mid-step retries once with no duplicate create", async () => {
  await deployWorld(async (world, cf) => {
    let deployAttempts = 0;
    const probe = interceptFetch(cf, (url, method) => (method === "POST" && url.endsWith("/deployments") && ++deployAttempts === 1 ? new Response("{}", { status: 401 }) : null));
    const result = await deploy(world);
    assert(!result.isError, result.text);
    assertEqual(probe.refreshes(), 2, "token refreshes");
    assertEqual(creates(cf), 1, "one create across the retry");
    assertEqual(JSON.parse(result.text).created, true, "still reports created");
    assertEqual(cf.deployments, 1, "one deployment landed");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM activity WHERE tool = ? AND event = 'tool.end'", DEPLOY_TOOL), 1, "one activity row");
  });
});

test("deploy: 401 twice refuses; missing scope and 403 give the same text", async () => {
  await deployWorld(async (world, cf) => {
    interceptFetch(cf, (url) => (url.endsWith("/shop-worker") ? new Response("{}", { status: 401 }) : null));
    const twice = await deploy(world);
    assert(twice.isError && twice.text === SCOPE_TEXT, twice.text);
  });
  await deployWorld(async (world, cf) => {
    interceptFetch(cf, (url) => (url.includes("/workers/workers/") ? new Response('{"secret":"cf body"}', { status: 403 }) : null));
    const denied = await deploy(world);
    assert(denied.isError && denied.text === SCOPE_TEXT, denied.text);
    world.sqlite.exec("UPDATE cf_connections SET scopes = 'd1.read'");
    const before = cf.calls.length;
    const missing = await deploy(world);
    assert(missing.isError && missing.text === SCOPE_TEXT, missing.text);
    assertEqual(cf.calls.length, before, "no Cloudflare call without the scope");
  });
});

test("deploy: Cloudflare OK plus a failing batch gives the retry hint, stamps the id, and the retry succeeds as an update", async () => {
  await deployWorld(async (world, cf) => {
    world.sqlite.exec("CREATE TRIGGER fail_record BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const failed = await deploy(world);
    assert(failed.isError && failed.text === "Deployed preview pr-1 (https://cf-chosen.example.workers.dev/) but could not record it; retry the call", failed.text);
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM activity WHERE tool = ? AND event = 'tool.end'", DEPLOY_TOOL), 0, "no success activity row");
    assertEqual((world.sqlite.prepare("SELECT cloudflare_id FROM project_previews").get() as { cloudflare_id: string }).cloudflare_id, "cf-1", "id stamped");
    world.sqlite.exec("DROP TRIGGER fail_record");
    const retry = await deploy(world);
    assert(!retry.isError, retry.text);
    const body = JSON.parse(retry.text) as { created: boolean; preview: { id: string } };
    assertEqual(body.created, false, "retry is an update");
    assertEqual(body.preview.id, "cf-1", "same preview id");
    assertEqual(creates(cf), 1, "one create across both calls");
    const rows = world.sqlite.prepare("SELECT payload FROM activity WHERE tool = ? AND event = 'tool.end'").all(DEPLOY_TOOL) as { payload: string }[];
    assertEqual(rows.length, 1, "one activity row");
    assert(rows[0]!.payload.includes('"op":"update"'), rows[0]!.payload);
  });
});

test("deploy: when the stamp also fails the text is unchanged and no activity row is written", async () => {
  await deployWorld(async (world) => {
    world.sqlite.exec("CREATE TRIGGER fail_record BEFORE UPDATE ON project_previews BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const failed = await deploy(world);
    assert(failed.isError && failed.text === "Deployed preview pr-1 (https://cf-chosen.example.workers.dev/) but could not record it; retry the call", failed.text);
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM activity WHERE tool = ? AND event = 'tool.end'", DEPLOY_TOOL), 0, "no success activity row");
  });
});

test("deploy: an existing preview with no row id is refused as not managed, with no write", async () => {
  await deployWorld(async (world, cf) => {
    cf.previews = [{ id: "cf-gate", name: "pr-1", slug: "pr-1" }];
    const result = await deploy(world);
    assert(result.isError && result.text === "Preview pr-1 exists and is not managed by this Project", result.text);
    assertEqual(writesOf(cf).length, 0, "no POST");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM activity WHERE tool = ? AND event = 'tool.end'", DEPLOY_TOOL), 0, "no success activity");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_previews"), 0, "claim row inserted by this call is removed");
  });
});

test("deploy: a row whose cloudflare_id differs from Cloudflare's id is refused as not managed", async () => {
  await deployWorld(async (world, cf) => {
    insertPreviewRow(world, "row-1", projectId(world, "shop"), "pr-1", "cf-old");
    cf.previews = [{ id: "cf-new", name: "pr-1", slug: "pr-1" }];
    const result = await deploy(world);
    assert(result.isError && result.text === "Preview pr-1 exists and is not managed by this Project", result.text);
    assertEqual(writesOf(cf).length, 0, "no POST");
    assertEqual((world.sqlite.prepare("SELECT cloudflare_id FROM project_previews").get() as { cloudflare_id: string }).cloudflare_id, "cf-old", "row unchanged");
  });
});

test("deploy: a 401 after the create landed retries without refusing the preview as unmanaged", async () => {
  await deployWorld(async (world, cf) => {
    const inner = globalThis.fetch;
    let fired = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await inner(input, init);
      if (!fired && init?.method === "POST" && String(input).endsWith("/previews")) {
        fired = true;
        return new Response("{}", { status: 401 });
      }
      return response;
    }) as typeof fetch;
    try {
      const result = await deploy(world);
      assert(!result.isError, result.text);
      assertEqual(JSON.parse(result.text).created, true, "created across the retry");
      assertEqual(creates(cf), 1, "no second create");
      assertEqual(cf.deployments, 1, "one deployment");
    } finally {
      globalThis.fetch = inner;
    }
  });
});

test("deploy: the returned URL is Cloudflare's urls[] entry even when it differs from the computed slug", async () => {
  await deployWorld(async (world, cf) => {
    cf.urls = [{ href: "https://totally-different-abc.example.workers.dev" }];
    const body = JSON.parse((await deploy(world)).text) as { preview: { url: string; slug: string } };
    assertEqual(body.preview.url, "https://totally-different-abc.example.workers.dev/", "url");
    assertEqual(body.preview.slug, "slug-x", "Cloudflare's slug");
    assertEqual(opened("project_previews.url", (world.sqlite.prepare("SELECT url FROM project_previews").get() as { url: string }).url), body.preview.url, "stored url");
  });
});

// ---- live notify ----

type LiveCall = { method: "notify" | "toolStart"; arg: Record<string, unknown> };
type LiveHarness = { calls: LiveCall[]; pending: Promise<unknown>[]; env: Env; call(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean }> };

/** A world whose env has a fake PROJECT_LIVE namespace and whose requests get a `waitUntil` that collects promises. */
async function liveWorld(mode: { fail?: "throw" | "reject" | "none" | "missing"; gate?: { release: () => void; wait: Promise<void> } } = {}): Promise<{ world: World; live: LiveHarness }> {
  const world = await twoWorlds();
  const calls: LiveCall[] = [];
  const pending: Promise<unknown>[] = [];
  const names: string[] = [];
  const stub = {
    notify: async (arg: Record<string, unknown>) => {
      calls.push({ method: "notify", arg });
      if (mode.gate) await mode.gate.wait;
      if (mode.fail === "throw") throw new RangeError("secret-message");
      if (mode.fail === "reject") return Promise.reject(new TypeError("secret-message"));
    },
    toolStart: async (arg: Record<string, unknown>) => {
      calls.push({ method: "toolStart", arg });
    },
  };
  const env = world.env;
  if (mode.fail !== "missing") {
    (env as unknown as { PROJECT_LIVE: unknown }).PROJECT_LIVE = {
      idFromName: (name: string) => (names.push(name), name),
      get: () => stub,
    };
  }
  const call: LiveHarness["call"] = async (name, args = {}) => {
    const request = new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok-a" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const json = (await (await handleMcp(request, env, { waitUntil: (promise: Promise<unknown>) => void pending.push(promise) })).json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: json.result.content[0]!.text, isError: json.result.isError === true };
  };
  return { world, live: { calls, pending, env, call } };
}

async function captureErrors(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const real = console.error;
  console.error = (...parts: unknown[]) => void lines.push(parts.map(String).join(" "));
  try {
    await run();
  } finally {
    console.error = real;
  }
  return lines;
}

function seqOf(world: World, tool: string): number {
  return Number((world.sqlite.prepare("SELECT seq FROM activity WHERE tool = ? ORDER BY seq DESC LIMIT 1").get(tool) as { seq: number }).seq);
}

test("a write notifies the DO with its committed seq only, inside waitUntil and without a payload", async () => {
  const { world, live } = await liveWorld();
  const result = await live.call("projects.create", { name: "shop", mode: "production" });
  assert(!result.isError, result.text);
  assertEqual(live.pending.length, 1, "one waitUntil");
  await Promise.all(live.pending);
  assertEqual(JSON.stringify(live.calls), JSON.stringify([{ method: "notify", arg: { seq: seqOf(world, "projects.create") } }]), "notify carries only the seq");
});

test("the notify is not awaited inline: a hung DO does not delay the tool result", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  const { world, live } = await liveWorld({ gate: { release, wait } });
  const result = await live.call("projects.create", { name: "shop", mode: "production" });
  assert(!result.isError, result.text);
  assertEqual(live.calls.length, 1, "notify started");
  assertEqual(count(world, `SELECT COUNT(*) AS n FROM projects WHERE ${nameIs('shop')}`), 1, "row committed");
  release();
  await Promise.all(live.pending);
});

test("a thrown or rejected notify logs live_notify_failed with the error name only, keeps the row and the tool result", async () => {
  for (const fail of ["throw", "reject"] as const) {
    const { world, live } = await liveWorld({ fail });
    const lines = await captureErrors(async () => {
      const result = await live.call("projects.create", { name: "shop", mode: "production" });
      assert(!result.isError, result.text);
      await Promise.all(live.pending);
    });
    assertEqual(lines.length, 1, `${fail}: one log`);
    assert(lines[0]!.startsWith("live_notify_failed"), `${fail}: ${lines[0]}`);
    assert(/RangeError|TypeError/.test(lines[0]!) && !lines[0]!.includes("secret-message"), `${fail}: name only, got ${lines[0]}`);
    assertEqual(live.calls.length, 1, `${fail}: no retry`);
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM activity WHERE tool = 'projects.create'"), 1, `${fail}: activity row stays`);
  }
});

test("a missing PROJECT_LIVE binding logs live_notify_failed and the tool still succeeds", async () => {
  const { world, live } = await liveWorld({ fail: "missing" });
  const lines = await captureErrors(async () => {
    const result = await live.call("projects.create", { name: "shop", mode: "production" });
    assert(!result.isError, result.text);
    await Promise.all(live.pending);
  });
  assertEqual(lines.length, 1, "one log");
  assert(lines[0]!.startsWith("live_notify_failed"), lines[0]!);
  assertEqual(count(world, `SELECT COUNT(*) AS n FROM projects WHERE ${nameIs('shop')}`), 1, "row committed");
});

test("a successful notify logs live_notified with the seq and nothing else", async () => {
  const { live } = await liveWorld();
  const lines = await withLog(async () => {
    await live.call("projects.create", { name: "shop", mode: "production" });
    await Promise.all(live.pending);
  });
  assertEqual(lines.join("|"), "live_notified 1", "log line");
});

test("write tools emit tool.start after prepare, then close it with a notify carrying the same call_id", async () => {
  const { world, live } = await liveWorld();
  await live.call("projects.create", { name: "shop", mode: "production" });
  await Promise.all(live.pending);
  live.calls.length = 0;
  await withCf(world, async () => {
    const result = await live.call("resources.attach", { project: "shop", kind: "d1", cloudflare_id: "db-1", label: "secret-label" });
    assert(!result.isError, result.text);
    await Promise.all(live.pending);
  });
  const [start, done] = live.calls;
  assertEqual(live.calls.length, 2, "toolStart then notify");
  assertEqual(start!.method, "toolStart", "first call");
  assertEqual(done!.method, "notify", "second call");
  const projectId = (world.sqlite.prepare(`SELECT id FROM projects WHERE ${nameIs('shop')}`).get() as { id: string }).id;
  assertEqual(Object.keys(start!.arg).sort().join(","), "actor_label,at,call_id,project_id,tool", "tool.start fields");
  assertEqual(start!.arg.project_id, projectId, "project id of this org");
  assertEqual(start!.arg.tool, "resources.attach", "tool");
  assert(/^[0-9a-f-]{36}$/.test(String(start!.arg.call_id)), "uuid call_id");
  assertEqual(done!.arg.call_id, start!.arg.call_id, "same call_id");
  assertEqual(done!.arg.seq, seqOf(world, "resources.attach"), "seq");
  const wire = JSON.stringify(live.calls);
  for (const secret of ["db-1", "secret-label", "cloudflare_id"]) assert(!wire.includes(secret), `no ${secret} on the wire`);
});

test("tool.start gets a fresh call_id per call, and a tool.error close carries it too", async () => {
  const { live } = await liveWorld();
  await live.call("projects.create", { name: "shop", mode: "production" });
  await live.call("resources.detach", { project: "shop", resource_id: "nope" });
  await live.call("resources.detach", { project: "shop", resource_id: "nope" });
  await Promise.all(live.pending);
  const starts = live.calls.filter((call) => call.method === "toolStart");
  const closes = live.calls.filter((call) => call.method === "notify" && call.arg.call_id !== undefined);
  assertEqual(starts.length, 2, "two starts");
  assert(starts[0]!.arg.call_id !== starts[1]!.arg.call_id, "fresh ids");
  assertEqual(closes.map((call) => call.arg.call_id).join(","), starts.map((call) => call.arg.call_id).join(","), "each start closed by its own notify");
});

test("a call refused before the Project resolves emits no tool.start", async () => {
  const { live } = await liveWorld();
  await live.call("resources.detach", { project: "missing", resource_id: "x" });
  await Promise.all(live.pending);
  assertEqual(live.calls.filter((call) => call.method === "toolStart").length, 0, "no start");
  assertEqual(live.calls.filter((call) => call.method === "notify").length, 1, "plain notify for the tool.error row");
  assertEqual(live.calls[0]!.arg.call_id, undefined, "no call_id");
});

test("non-write tools emit no tool.start", async () => {
  const { world, live } = await liveWorld();
  await live.call("projects.create", { name: "shop", mode: "production" });
  await live.call("projects.list");
  await withCf(world, async () => {
    await live.call("resources.list", { project: "shop" });
    await live.call("resources.discover", { project: "shop", kind: "d1" });
  });
  await live.call("previews.list", { project: "shop" });
  await Promise.all(live.pending);
  assertEqual(live.calls.filter((call) => call.method === "toolStart").length, 0, "no tool.start");
  assert(live.calls.every((call) => call.arg.call_id === undefined), "no call_id on read notifies");
});

/** A second Connection of acct-a on the same Cloudflare account, with an MCP token `tok-a2`; the Project stays on conn-a. */
async function repointWorld(opts: { cfAccount?: string; revoked?: boolean; tokenClient?: string } = {}) {
  const world = await twoWorlds();
  world.sqlite.exec(`UPDATE cf_connections SET token_client = 'mcp' WHERE id IN ('conn-a', 'conn-b')`);
  world.sqlite.exec(`INSERT OR IGNORE INTO memberships (org_id, account_id, role, created_at) VALUES ('org-a', 'acct-a', 'owner', '${NOW}')`);
  world.sqlite.exec(
    `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, scopes, revoked_at, token_client, created_at, updated_at)
     VALUES ('conn-a2', 'acct-a', 'u2-acct-a', '${opts.cfAccount ?? "cfa-a"}', 'Second Account', 'enc', 's', ${opts.revoked ? `'${NOW}'` : "NULL"}, '${opts.tokenClient ?? "mcp"}', '${NOW}', '${NOW}')`,
  );
  await mint(world, "tok-a2", { org: "org-a", acct: "acct-a", conn: "conn-a2" });
  return world;
}
function seedResource(world: World, id: string, projectId: string, conn: string, cloudflareId: string, label: string | null) {
  world.sqlite
    .prepare("INSERT INTO project_resources (id, org_id, project_id, connection_id, kind, cloudflare_id, label, created_at) VALUES (?, 'org-a', ?, ?, 'd1', ?, ?, ?)")
    .run(id, projectId, conn, cloudflareId, label, NOW);
}
function seedPreview(world: World, id: string, projectId: string, conn: string, worker: string, name: string) {
  world.sqlite
    .prepare("INSERT INTO project_previews (id, org_id, project_id, connection_id, worker, name, created_at, updated_at) VALUES (?, 'org-a', ?, ?, ?, ?, ?, ?)")
    .run(id, projectId, conn, worker, name, NOW, NOW);
}
const connectionOf = (world: World, table: string, id: string) => (world.sqlite.prepare(`SELECT connection_id AS c FROM ${table} WHERE id = ?`).get(id) as { c: string }).c;
async function withNoFetch(run: (calls: string[]) => Promise<void>): Promise<void> {
  const calls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response("{}", { status: 500 });
  }) as unknown as typeof fetch;
  try {
    await run(calls);
  } finally {
    globalThis.fetch = real;
  }
}

test("projects.repoint moves the Project, its resources and previews; one repoint activity row; no fetch", async () => {
  const world = await repointWorld();
  const id = await project(world, "tok-a", "shop");
  seedResource(world, "r1", id, "conn-a", "db-1", "main");
  seedPreview(world, "pv1", id, "conn-a", "shop-worker", "feat");
  const before = count(world, "SELECT COUNT(*) AS n FROM activity WHERE tool = 'projects.repoint' AND event = 'tool.end'");
  await withNoFetch(async (calls) => {
    const result = await world.call("tok-a2", "projects.repoint", { project: "shop" });
    assert(!result.isError, result.text);
    const body = JSON.parse(result.text) as { repointed: boolean; project: { id: string; name: string }; cf_account_name: string };
    assert(body.repointed && body.project.id === id && body.cf_account_name === "Second Account", "result");
    assertEqual(calls.length, 0, "no Cloudflare fetch");
  });
  assertEqual(connectionOf(world, "projects", id), "conn-a2", "project moved");
  assertEqual(connectionOf(world, "project_resources", "r1"), "conn-a2", "resource moved");
  assertEqual(connectionOf(world, "project_previews", "pv1"), "conn-a2", "preview moved");
  assertEqual(count(world, "SELECT COUNT(*) AS n FROM activity WHERE tool = 'projects.repoint' AND event = 'tool.end'") - before, 1, "one tool.end row");
  const row = lastActivity(world, "projects.repoint");
  assertEqual(JSON.stringify((JSON.parse(row.payload) as { changes: unknown }).changes), JSON.stringify([{ kind: "project", op: "repoint", id }]), "change");
  assert(row.summary.includes("Second Account"), "summary names the account");
});

test("projects.repoint emits one tool.start and one notify with the closing call id", async () => {
  const { world, live } = await liveWorld();
  world.sqlite.exec(`UPDATE cf_connections SET token_client = 'mcp'`);
  world.sqlite.exec(`INSERT OR IGNORE INTO memberships (org_id, account_id, role, created_at) VALUES ('org-a', 'acct-a', 'owner', '${NOW}')`);
  world.sqlite.exec(
    `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, scopes, token_client, created_at, updated_at)
     VALUES ('conn-old', 'acct-a', 'u2', 'cfa-a', 'Old', 'enc', 's', 'mcp', '${NOW}', '${NOW}')`,
  );
  world.sqlite.exec(
    `INSERT INTO projects (id, org_id, connection_id, name, mode, created_by_account_id, created_at, updated_at) VALUES ('p-old', 'org-a', 'conn-old', 'shop', 'production', 'acct-a', '${NOW}', '${NOW}')`,
  );
  await live.call("projects.repoint", { project: "shop" });
  await Promise.all(live.pending);
  assertEqual(live.calls.filter((call) => call.method === "toolStart").length, 1, "one tool.start");
  const notifies = live.calls.filter((call) => call.method === "notify");
  assertEqual(notifies.length, 1, "one notify");
  assert(typeof notifies[0]!.arg.call_id === "string", "notify closes the call");
});

test("projects.repoint on a Project already on the target: repointed false, tool.end without changes", async () => {
  const world = await repointWorld();
  const id = await project(world, "tok-a", "shop");
  const result = await world.call("tok-a", "projects.repoint", { project: id });
  assert(!result.isError && (JSON.parse(result.text) as { repointed: boolean }).repointed === false, result.text);
  const row = lastActivity(world, "projects.repoint");
  assertEqual(row.event, "tool.end", "event");
  assert(!row.payload.includes("changes"), "no changes");
  assert(row.summary.includes("already uses this connection"), "summary");
});

test("projects.repoint across Cloudflare accounts is refused naming the account, not its id", async () => {
  const world = await repointWorld({ cfAccount: "cfa-other" });
  const id = await project(world, "tok-a", "shop");
  const result = await world.call("tok-a2", "projects.repoint", { project: "shop" });
  assert(result.isError, "refused");
  assert(result.text.includes("Alpha Account"), "names account");
  assert(!result.text.includes("cfa-a") && !result.text.includes("cfa-other"), "no account id");
  assertEqual(connectionOf(world, "projects", id), "conn-a", "unchanged");
});

test("projects.repoint to a token_client none target gives the reconnect refusal", async () => {
  const world = await repointWorld({ tokenClient: "none" });
  const id = await project(world, "tok-a", "shop");
  const result = await world.call("tok-a2", "projects.repoint", { project: "shop" });
  assert(result.isError && result.text.startsWith("Reconnect required"), result.text);
  assertEqual(connectionOf(world, "projects", id), "conn-a", "unchanged");
});

test("projects.repoint with a token on a revoked Connection never reaches the tool (401) and moves nothing", async () => {
  const world = await repointWorld();
  const id = await project(world, "tok-a", "shop");
  world.sqlite.exec(`UPDATE cf_connections SET revoked_at = '${NOW}' WHERE id = 'conn-a2'`);
  const response = await world.rpc("tok-a2", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "projects.repoint", arguments: { project: "shop" } } });
  assertEqual(response.status, 401, "status");
  assertEqual(connectionOf(world, "projects", id), "conn-a", "unchanged");
});

test("projects.repoint by a non-owner membership is refused", async () => {
  const world = await repointWorld();
  const id = await project(world, "tok-a", "shop");
  world.sqlite.exec("PRAGMA ignore_check_constraints = ON");
  world.sqlite.exec("UPDATE memberships SET role = 'member' WHERE org_id = 'org-a'");
  const result = await world.call("tok-a2", "projects.repoint", { project: "shop" });
  assert(result.isError && result.text.includes("Only an organization owner"), result.text);
  assertEqual(connectionOf(world, "projects", id), "conn-a", "unchanged");
});

test("projects.repoint with no membership row is refused (authenticate needs the membership)", async () => {
  const world = await repointWorld();
  await project(world, "tok-a", "shop");
  world.sqlite.exec("DELETE FROM memberships WHERE org_id = 'org-a'");
  const response = await world.rpc("tok-a2", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "projects.repoint", arguments: { project: "shop" } } });
  assertEqual(response.status, 401, "status");
});

test("projects.repoint resource conflict refuses with the labels (at most 5) and writes nothing", async () => {
  const world = await repointWorld();
  const id = await project(world, "tok-a", "shop");
  const other = await project(world, "tok-a2", "other");
  for (let i = 0; i < 7; i++) {
    seedResource(world, `r${i}`, id, "conn-a", `db-${i}`, `label-${i}`);
    seedResource(world, `x${i}`, other, "conn-a2", `db-${i}`, `label-${i}`);
  }
  const result = await world.call("tok-a2", "projects.repoint", { project: "shop" });
  assert(result.isError && result.text.startsWith("7 item(s) are already attached"), result.text);
  assert(result.text.includes("label-0") && result.text.includes("label-4") && !result.text.includes("label-5"), "five labels");
  assertEqual(connectionOf(world, "projects", id), "conn-a", "project unchanged");
  assertEqual(connectionOf(world, "project_resources", "r0"), "conn-a", "resource unchanged");
  assert(!lastActivity(world, "projects.repoint").payload.includes("repoint"), "no repoint change logged");
});

test("projects.repoint preview conflict refuses with the names and writes nothing", async () => {
  const world = await repointWorld();
  const id = await project(world, "tok-a", "shop");
  const other = await project(world, "tok-a2", "other");
  seedPreview(world, "pv1", id, "conn-a", "w", "feat");
  seedPreview(world, "pv2", other, "conn-a2", "w", "feat");
  const result = await world.call("tok-a2", "projects.repoint", { project: "shop" });
  assert(result.isError && result.text.includes("1 item(s)") && result.text.includes("w/feat"), result.text);
  assertEqual(connectionOf(world, "projects", id), "conn-a", "project unchanged");
  assertEqual(connectionOf(world, "project_previews", "pv1"), "conn-a", "preview unchanged");
});

test("projects.repoint of another org's Project id gives Project not found", async () => {
  const world = await repointWorld();
  const bId = await project(world, "tok-b", "theirs");
  const result = await world.call("tok-a2", "projects.repoint", { project: bId });
  assert(result.isError && result.text === "Project not found", result.text);
  assertEqual(connectionOf(world, "projects", bId), "conn-b", "unchanged");
});

test("projects.repoint takes only project: a connection argument is refused", async () => {
  const world = await repointWorld();
  await project(world, "tok-a", "shop");
  const result = await world.call("tok-a2", "projects.repoint", { project: "shop", connection: "conn-b" });
  assert(result.isError && result.text.startsWith("Unknown argument"), result.text);
});

test("projects.list shows connection this, other and reconnect_required", async () => {
  const world = await repointWorld();
  await project(world, "tok-a", "p-other");
  await project(world, "tok-a2", "p-this");
  await project(world, "tok-a", "p-revoked");
  await project(world, "tok-a", "p-none");
  world.sqlite.exec(`INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, scopes, revoked_at, token_client, created_at, updated_at)
    VALUES ('conn-rev', 'acct-a', 'u3', 'cfa-a', 'R', 'enc', 's', '${NOW}', 'mcp', '${NOW}', '${NOW}'), ('conn-none', 'acct-a', 'u4', 'cfa-a', 'N', '', '', NULL, 'none', '${NOW}', '${NOW}')`);
  world.sqlite.exec(`UPDATE projects SET connection_id = 'conn-rev' WHERE ${nameIs('p-revoked')}`);
  world.sqlite.exec(`UPDATE projects SET connection_id = 'conn-none' WHERE ${nameIs('p-none')}`);
  const listed = JSON.parse((await world.call("tok-a2", "projects.list")).text) as { projects: { name: string; connection: string }[] };
  const by = Object.fromEntries(listed.projects.map((p) => [p.name, p.connection]));
  assertEqual(JSON.stringify(by), JSON.stringify({ "p-none": "reconnect_required", "p-other": "other", "p-revoked": "reconnect_required", "p-this": "this" }), "states");
});

function seedRepoLink(world: World, projectId: string, org: string, repo: string): void {
  world.sqlite
    .prepare("INSERT INTO project_repos (id, org_id, project_id, provider, namespace, repo_name, repo_full_name, production_branch, builds_connected, created_at, updated_at) VALUES (?, ?, ?, 'github', 'acme', ?, ?, 'main', 1, ?, ?)")
    .run(`link-${projectId}`, org, projectId, repo, `acme/${repo}`, NOW, NOW);
}

test("projects.create with primary_script copies the sibling repo link in the same batch; a different Worker or account copies nothing", async () => {
  const world = await setup();
  await mint(world, "tok-a", A);
  await mint(world, "tok-b", B);
  world.sqlite.exec(`INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, scopes, token_client, created_at, updated_at)
    VALUES ('conn-a2', 'acct-a', 'u-a2', 'cfa-other', 'Other', 'enc', 's', 'mcp', '${NOW}', '${NOW}')`);
  const first = JSON.parse((await world.call("tok-a", "projects.create", { name: "one", mode: "production", primary_script: "shop" })).text) as { project: { id: string } };
  seedRepoLink(world, first.project.id, "org-a", "web");
  // another org's Project on the same script name must not leak its link
  const foreign = JSON.parse((await world.call("tok-b", "projects.create", { name: "theirs", mode: "production", primary_script: "shop" })).text) as { project: { id: string } };
  assertEqual(count(world, "SELECT count(*) AS n FROM project_repos WHERE project_id = ?", foreign.project.id), 0, "other org copies nothing");

  const second = JSON.parse((await world.call("tok-a", "projects.create", { name: "two", mode: "preview", primary_script: "shop" })).text) as { project: { id: string } };
  const copied = world.sqlite.prepare("SELECT * FROM project_repos WHERE project_id = ?").get(second.project.id) as Record<string, unknown>;
  assertEqual(copied.repo_full_name, "acme/web", "link copied");
  assertEqual(copied.builds_connected, 1, "builds flag copied");
  assertEqual(copied.org_id, "org-a", "org kept");
  assert(copied.id !== `link-${first.project.id}`, "fresh row id");

  const otherWorker = JSON.parse((await world.call("tok-a", "projects.create", { name: "three", mode: "production", primary_script: "blog" })).text) as { project: { id: string } };
  assertEqual(count(world, "SELECT count(*) AS n FROM project_repos WHERE project_id = ?", otherWorker.project.id), 0, "different Worker copies nothing");
  const noScript = JSON.parse((await world.call("tok-a", "projects.create", { name: "four", mode: "production" })).text) as { project: { id: string } };
  assertEqual(count(world, "SELECT count(*) AS n FROM project_repos WHERE project_id = ?", noScript.project.id), 0, "no primary_script copies nothing");

  // same org and Worker but a Project on a different Cloudflare account is not a sibling
  world.sqlite.exec(`INSERT INTO projects (id, org_id, connection_id, name, mode, primary_script, created_by_account_id, created_at, updated_at)
    VALUES ('p-acct2', 'org-a', 'conn-a2', 'acct2', 'production', 'shop2', 'acct-a', '${NOW}', '${NOW}')`);
  seedRepoLink(world, "p-acct2", "org-a", "elsewhere");
  const crossAccount = JSON.parse((await world.call("tok-a", "projects.create", { name: "five", mode: "production", primary_script: "shop2" })).text) as { project: { id: string } };
  assertEqual(count(world, "SELECT count(*) AS n FROM project_repos WHERE project_id = ?", crossAccount.project.id), 0, "different account copies nothing");
  assertEqual(count(world, "SELECT count(*) AS n FROM activity WHERE tool = 'projects.create' AND org_id = 'org-a'"), 5, "activity rows unchanged by the copy");
});

/** org-a owned by acct-a; acct-b is a plain `member` of org-a and holds token `tok-bm` (org-a, conn-b). */
async function sharedOrgWorld() {
  const world = await twoWorlds();
  world.sqlite.exec(`UPDATE cf_connections SET token_client = 'mcp' WHERE id IN ('conn-a', 'conn-b')`);
  world.sqlite.exec(`INSERT OR IGNORE INTO memberships (org_id, account_id, role, created_at) VALUES ('org-a', 'acct-a', 'owner', '${NOW}')`);
  world.sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-a', 'acct-b', 'member', '${NOW}')`);
  await mint(world, "tok-bm", { org: "org-a", acct: "acct-b", conn: "conn-b" });
  return world;
}

test("member tools: projects.list in a shared org shows every Project, marking the other Account's Connection", async () => {
  const world = await sharedOrgWorld();
  await project(world, "tok-a", "owned");
  await project(world, "tok-bm", "members");
  const listed = JSON.parse((await world.call("tok-bm", "projects.list")).text) as { projects: { name: string; connection: string }[] };
  assertEqual(listed.projects.map((p) => `${p.name}:${p.connection}`).join(","), "members:this,owned:other", "member sees both");
  const ownerView = JSON.parse((await world.call("tok-a", "projects.list")).text) as { projects: { name: string; connection: string }[] };
  assertEqual(ownerView.projects.map((p) => `${p.name}:${p.connection}`).join(","), "members:other,owned:this", "owner sees both");
});

test("member tools: a Cloudflare tool on another Account's Project is refused with the new text and no fetch", async () => {
  const world = await sharedOrgWorld();
  await project(world, "tok-a", "owned");
  await withNoFetch(async (calls) => {
    const result = await world.call("tok-bm", "resources.discover", { project: "owned", kind: "d1" });
    assert(result.isError, "refused");
    assertEqual(result.text, "This Project uses another member's Cloudflare connection. Only that member can run Cloudflare tools on it.", "text");
    assertEqual(calls.length, 0, "no Cloudflare fetches");
  });
});

test("member tools: projects.create by a member uses the member's own Connection", async () => {
  const world = await sharedOrgWorld();
  const id = await project(world, "tok-bm", "members");
  const row = world.sqlite.prepare("SELECT org_id, connection_id, created_by_account_id FROM projects WHERE id = ?").get(id) as Record<string, string>;
  assertEqual(row.org_id, "org-a", "org");
  assertEqual(row.connection_id, "conn-b", "member's Connection");
  assertEqual(row.created_by_account_id, "acct-b", "creator");
});

test("member tools: projects.repoint by a member is refused and changes nothing", async () => {
  const world = await sharedOrgWorld();
  const id = await project(world, "tok-a", "owned");
  const result = await world.call("tok-bm", "projects.repoint", { project: "owned" });
  assert(result.isError && result.text.includes("Only an organization owner"), result.text);
  assertEqual(connectionOf(world, "projects", id), "conn-a", "unchanged");
});


// ---- projects.import ----

type ImportManifest = { format?: string; version?: number; exported_at?: string; project?: { runtime_id: string; name: string }; workers?: string[]; resources?: { kind: string; cloudflare_id: string; label: string | null }[]; [key: string]: unknown };
function manifestOf(over: ImportManifest = {}): string {
  return JSON.stringify({
    format: "flarepunk.runtime-project",
    version: 1,
    exported_at: NOW,
    project: { runtime_id: "rt-1", name: "shop" },
    workers: ["shop-worker"],
    resources: [
      { kind: "d1", cloudflare_id: "db-1", label: "main" },
      { kind: "d1", cloudflare_id: "db-2", label: null },
    ],
    ...over,
  });
}
/** withCf plus a Workers script lookup: `scripts` are the Worker names that exist; `fail` forces a status on one path substring. */
async function withImportCf(world: World, scripts: string[], run: (cf: CfFake) => Promise<void>, fail?: { match: string; status: number }, previewOnly: string[] = []): Promise<void> {
  await withCf(world, async (cf) => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.includes("/oauth2/token")) {
        if (fail && url.includes(fail.match)) {
          cf.calls.push(url);
          return new Response("{}", { status: fail.status });
        }
        const script = url.match(/\/workers\/(scripts|services)\/([^/?]+)$/);
        if (script) {
          cf.calls.push(url);
          const name = decodeURIComponent(script[2]!);
          const found = scripts.includes(name) || (script[1] === "services" && previewOnly.includes(name));
          return found ? Response.json({ result: {} }) : Response.json({ errors: [] }, { status: 404 });
        }
      }
      return inner(input, init);
    }) as unknown as typeof fetch;
    try {
      await run(cf);
    } finally {
      globalThis.fetch = inner;
    }
  });
}
const importCall = (world: World, manifest: string, extra: Record<string, unknown> = {}, token = "tok-a") => world.call(token, "projects.import", { manifest, ...extra });
const projectCount = (world: World) => count(world, "SELECT COUNT(*) AS n FROM projects");
const importActivity = (world: World) => count(world, "SELECT COUNT(*) AS n FROM activity WHERE tool = 'projects.import' AND event = 'tool.end'");

test("projects.import happy path: one Worker and two D1s give one Project, two resources, one activity row with 3 changes, one notify", async () => {
  const { world, live } = await liveWorld();
  await withImportCf(world, ["shop-worker"], async () => {
    const result = await live.call("projects.import", { manifest: manifestOf() });
    assert(!result.isError, result.text);
    await Promise.all(live.pending);
    const body = JSON.parse(result.text) as { project: { id: string; name: string; mode: string; primary_script: string | null }; attached: unknown[]; skipped: unknown[]; warnings: string[] };
    assertEqual(JSON.stringify(Object.keys(body)), JSON.stringify(["project", "attached", "skipped", "warnings"]), "return keys");
    assertEqual(JSON.stringify(body.project), JSON.stringify({ id: body.project.id, name: "shop", mode: "production", primary_script: "shop-worker" }), "project");
    assertEqual(JSON.stringify(body.attached), JSON.stringify([{ cloudflare_id: "db-1", label: "main" }, { cloudflare_id: "db-2", label: null }]), "attached");
    assertEqual(body.skipped.length + body.warnings.length, 0, "nothing skipped");
    const row = world.sqlite.prepare("SELECT connection_id, org_id, import_source, created_by_account_id, primary_script FROM projects WHERE id = ?").get(body.project.id) as Record<string, string>;
    assert(row.primary_script !== "shop-worker", "primary_script sealed at rest");
    assertEqual(JSON.stringify({ ...row, primary_script: opened("projects.primary_script", row.primary_script) }), JSON.stringify({ connection_id: "conn-a", org_id: "org-a", import_source: "runtime:rt-1", created_by_account_id: "acct-a", primary_script: "shop-worker" }), "project row");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_resources WHERE project_id = ? AND connection_id = 'conn-a'", body.project.id), 2, "two resources");
    assertEqual(importActivity(world), 1, "one tool.end");
    const activity = lastActivity(world, "projects.import");
    assertEqual(activity.summary, "Imported runtime project shop as shop: 2 attached, 0 skipped", "summary");
    assertEqual(activity.project_id, body.project.id, "activity project");
    const changes = (JSON.parse(activity.payload) as { changes: { kind: string; op: string; id: string }[] }).changes;
    assertEqual(changes.length, 3, "3 changes");
    assertEqual(JSON.stringify(changes[0]), JSON.stringify({ kind: "project", op: "create", id: body.project.id }), "project change");
    assert(changes.slice(1).every((change) => change.kind === "resource" && change.op === "attach"), "attach changes");
    const starts = live.calls.filter((call) => call.method === "toolStart");
    const notifies = live.calls.filter((call) => call.method === "notify");
    assertEqual(starts.length, 1, "one tool.start");
    assertEqual(starts[0]!.arg.project_id, body.project.id, "start carries the new project id");
    assertEqual(notifies.length, 1, "one notify");
    assertEqual(notifies[0]!.arg.call_id, starts[0]!.arg.call_id, "same call id");
  });
});

test("projects.import validation: wrong format, version, oversize, unknown keys, bad id, too many resources each refuse and write nothing", async () => {
  const world = await twoWorlds();
  const many = Array.from({ length: 201 }, (_, i) => ({ kind: "d1", cloudflare_id: `id-${i}`, label: null }));
  const cases2: [string, string, string][] = [
    ["format", manifestOf({ format: "other" }), "format"],
    ["version", manifestOf({ version: 2 }), "version"],
    ["oversize", manifestOf({ exported_at: "x".repeat(70000) }), "manifest"],
    ["unknown key", manifestOf({ origin: "https://runtime.example" }), "origin"],
    ["bad id", manifestOf({ resources: [{ kind: "d1", cloudflare_id: "bad id!", label: null }] }), "resources.cloudflare_id"],
    ["too many resources", manifestOf({ resources: many }), "resources"],
    ["not JSON", "nope", "manifest"],
    ["long label", manifestOf({ resources: [{ kind: "d1", cloudflare_id: "db-1", label: "x".repeat(81) }] }), "resources.label"],
    ["empty name", manifestOf({ project: { runtime_id: "rt-1", name: "   " } }), "project.name"],
  ];
  await withNoFetch(async (fetched) => {
    for (const [label, manifest, field] of cases2) {
      const result = await importCall(world, manifest);
      assert(result.isError, `${label} refused`);
      assertEqual(result.text, `This is not a valid Flarepunk export: ${field}`, label);
    }
    assertEqual(fetched.length, 0, "no Cloudflare call");
  });
  assertEqual(projectCount(world), 0, "no project");
  assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_resources"), 0, "no resources");
  assertEqual(importActivity(world), 0, "no tool.end row");
});

test("projects.import name clash refuses; name works around it", async () => {
  const world = await twoWorlds();
  await project(world, "tok-a", "shop");
  await withImportCf(world, ["shop-worker"], async () => {
    const clash = await importCall(world, manifestOf());
    assertEqual(clash.text, 'A project named shop already exists. Pass `name` to import under another name.', "clash text");
    assert(clash.isError, "error");
    assertEqual(projectCount(world), 1, "nothing written");
    const ok = await importCall(world, manifestOf(), { name: "shop-2" });
    assert(!ok.isError, ok.text);
    assertEqual((JSON.parse(ok.text) as { project: { name: string } }).project.name, "shop-2", "renamed");
    assertEqual(lastActivity(world, "projects.import").summary, "Imported runtime project shop as shop-2: 2 attached, 0 skipped", "summary names both");
  });
});

test("projects.import a second import of the same runtime id refuses with the existing name, even under another name", async () => {
  const world = await twoWorlds();
  await withImportCf(world, ["shop-worker"], async () => {
    assert(!(await importCall(world, manifestOf(), { name: "first" })).isError, "first import");
    for (const extra of [{}, { name: "second" }]) {
      const again = await importCall(world, manifestOf(), extra);
      assert(again.isError, "refused");
      assertEqual(again.text, "Runtime project shop was already imported as first", "text");
    }
    assertEqual(projectCount(world), 1, "one project");
  });
});

test("projects.import with several Workers needs primary_script; a script outside workers is refused", async () => {
  const world = await twoWorlds();
  const several = manifestOf({ workers: ["a", "b", "c"], resources: [] });
  await withImportCf(world, ["b"], async () => {
    const none = await importCall(world, several);
    assertEqual(none.text, "This export has several Workers: a, b, c. Pass `primary_script`.", "list");
    assert(none.isError, "refused");
    const outside = await importCall(world, several, { primary_script: "z" });
    assert(outside.isError && outside.text.includes("not one of this export's Workers"), outside.text);
    assertEqual(projectCount(world), 0, "nothing written");
    const ok = await importCall(world, several, { primary_script: "b" });
    assert(!ok.isError, ok.text);
    assertEqual((JSON.parse(ok.text) as { project: { primary_script: string } }).project.primary_script, "b", "chosen");
  });
});

test("projects.import with no Workers has a null primary_script and checks no script", async () => {
  const world = await twoWorlds();
  await withImportCf(world, [], async (cf) => {
    const ok = await importCall(world, manifestOf({ workers: [], resources: [] }));
    assert(!ok.isError, ok.text);
    assertEqual((JSON.parse(ok.text) as { project: { primary_script: string | null } }).project.primary_script, null, "null");
    assert(!cf.calls.some((url) => url.includes("/workers/scripts/")), "no script lookup");
  });
});

test("projects.import a primary script missing in Cloudflare stays null with a warning", async () => {
  const world = await twoWorlds();
  await withImportCf(world, [], async () => {
    const ok = await importCall(world, manifestOf());
    assert(!ok.isError, ok.text);
    const body = JSON.parse(ok.text) as { project: { primary_script: string | null }; warnings: string[] };
    assertEqual(body.project.primary_script, null, "null");
    assertEqual(body.warnings.length, 1, "one warning");
    assert(body.warnings[0]!.includes("shop-worker"), "names the Worker");
    assertEqual((world.sqlite.prepare("SELECT primary_script AS s FROM projects").get() as { s: string | null }).s, null, "stored null");
  });
});

test("projects.import finds a preview-only Worker through the services endpoint", async () => {
  const world = await twoWorlds();
  await withImportCf(world, [], async (cf) => {
    const ok = await importCall(world, manifestOf());
    assert(!ok.isError, ok.text);
    const body = JSON.parse(ok.text) as { project: { primary_script: string | null }; warnings: string[] };
    assertEqual(body.project.primary_script, "shop-worker", "primary script kept");
    assertEqual(body.warnings.length, 0, "no warning");
    assert(cf.calls.some((url) => String(url).includes("/workers/services/shop-worker")), "services lookup made");
  }, undefined, ["shop-worker"]);
});

test("projects.import skips a missing D1, a D1 held by another Project, and an r2 resource, each with its reason", async () => {
  const world = await twoWorlds();
  const other = await project(world, "tok-a", "other");
  seedResourceFor(world, "held", other, "conn-a", "db-2");
  const manifest = manifestOf({
    resources: [
      { kind: "d1", cloudflare_id: "db-1", label: "main" },
      { kind: "d1", cloudflare_id: "db-2", label: null },
      { kind: "d1", cloudflare_id: "db-gone", label: null },
      { kind: "r2", cloudflare_id: "bucket-1", label: "files" },
    ],
  });
  await withImportCf(world, ["shop-worker"], async (cf) => {
    const ok = await importCall(world, manifest);
    assert(!ok.isError, ok.text);
    const body = JSON.parse(ok.text) as { attached: { cloudflare_id: string }[]; skipped: { kind: string; cloudflare_id: string; reason: string }[] };
    assertEqual(JSON.stringify(body.attached.map((a) => a.cloudflare_id)), JSON.stringify(["db-1"]), "attached");
    const reasons = Object.fromEntries(body.skipped.map((s) => [s.cloudflare_id, `${s.kind}:${s.reason}`]).sort());
    assertEqual(JSON.stringify(reasons), JSON.stringify({ "bucket-1": "r2:kind not supported yet", "db-2": "d1:already attached to other", "db-gone": "d1:not in this Cloudflare account" }), "reasons");
    assert(!cf.calls.some((url) => url.includes("bucket-1")), "no Cloudflare call for r2");
    assertEqual(lastActivity(world, "projects.import").summary, "Imported runtime project shop as shop: 1 attached, 3 skipped", "summary");
  });
});
function seedResourceFor(world: World, id: string, projectId: string, conn: string, cloudflareId: string) {
  world.sqlite
    .prepare("INSERT INTO project_resources (id, org_id, project_id, connection_id, kind, cloudflare_id, label, created_at) VALUES (?, 'org-a', ?, ?, 'd1', ?, NULL, ?)")
    .run(id, projectId, conn, cloudflareId, NOW);
}

test("projects.import Cloudflare 401 twice, 403 and 5xx each refuse and write nothing", async () => {
  for (const [label, status, match, text] of [
    ["401 on the Worker", 401, "/workers/scripts/", "Cloudflare denied access to this account's databases"],
    ["401 on a D1", 401, "/d1/database/db-2", "Cloudflare denied access to this account's databases"],
    ["403", 403, "/d1/database/db-1", "Cloudflare denied access to this account's databases"],
    ["5xx on the Worker", 503, "/workers/scripts/", "Cloudflare unavailable, retry"],
    ["5xx on a D1", 500, "/d1/database/db-2", "Cloudflare unavailable, retry"],
  ] as const) {
    const world = await twoWorlds();
    await withImportCf(
      world,
      ["shop-worker"],
      async () => {
        const result = await importCall(world, manifestOf());
        assert(result.isError, `${label} refused`);
        assertEqual(result.text, text, label);
        assertEqual(projectCount(world), 0, `${label}: no project`);
        assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_resources"), 0, `${label}: no resources`);
        assertEqual(importActivity(world), 0, `${label}: no tool.end`);
      },
      { match, status },
    );
  }
});

test("projects.import copies the repo link of sibling Projects on the same Worker", async () => {
  const world = await twoWorlds();
  const sibling = await project(world, "tok-a", "sibling");
  world.sqlite.exec(`UPDATE projects SET primary_script = 'shop-worker' WHERE id = '${sibling}'`);
  seedRepoLink(world, sibling, "org-a", "web");
  await withImportCf(world, ["shop-worker"], async () => {
    const ok = await importCall(world, manifestOf());
    assert(!ok.isError, ok.text);
    const id = (JSON.parse(ok.text) as { project: { id: string } }).project.id;
    const copied = world.sqlite.prepare("SELECT repo_full_name FROM project_repos WHERE project_id = ?").get(id) as { repo_full_name: string } | undefined;
    assertEqual(opened("project_repos.repo_full_name", copied?.repo_full_name ?? null), "acme/web", "link copied");
  });
});

test("projects.import by a member lands on the member's own Connection in the shared org", async () => {
  const world = await sharedOrgWorld();
  await withImportCf(world, ["shop-worker"], async () => {
    const result = await importCall(world, manifestOf(), {}, "tok-bm");
    assert(!result.isError, result.text);
    const id = (JSON.parse(result.text) as { project: { id: string } }).project.id;
    const row = world.sqlite.prepare("SELECT org_id, connection_id, created_by_account_id FROM projects WHERE id = ?").get(id) as Record<string, string>;
    assertEqual(JSON.stringify(row), JSON.stringify({ org_id: "org-a", connection_id: "conn-b", created_by_account_id: "acct-b" }), "member's Connection");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_resources WHERE connection_id = 'conn-b'"), 2, "resources on the member's Connection");
  });
});

test("projects.import a UNIQUE race on the resources refuses with the retry text and writes nothing", async () => {
  const world = await twoWorlds();
  await withImportCf(world, ["shop-worker"], async () => {
    // the race: another Project takes db-2 after the checks and before the batch
    const racer = await project(world, "tok-a", "racer");
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await inner(input, init);
      if (String(input).endsWith("/d1/database/db-2")) seedResourceFor(world, "raced", racer, "conn-a", "db-2");
      return response;
    }) as unknown as typeof fetch;
    const result = await importCall(world, manifestOf());
    assert(result.isError, "refused");
    assertEqual(result.text, "Another change touched these resources; retry", "text");
    assertEqual(projectCount(world), 1, "only the racer project");
    assertEqual(count(world, "SELECT COUNT(*) AS n FROM project_resources WHERE project_id <> ?", racer), 0, "no import resources");
  });
});

test("projects.import arguments: optional types and the mode value are checked", async () => {
  const world = await twoWorlds();
  const bad: [Record<string, unknown>, string][] = [
    [{ name: 5 }, "name must be a string"],
    [{ primary_script: 5 }, "primary_script must be a string"],
    [{ mode: "live" }, "mode must be 'production' or 'preview'"],
    [{ project: "x" }, "Unknown argument: project"],
  ];
  for (const [extra, message] of bad) {
    const result = await importCall(world, manifestOf(), extra);
    assert(result.isError, "refused");
    assertEqual(result.text, message, message);
  }
  assertEqual((await world.call("tok-a", "projects.import", {})).text, "manifest is required and must be a non-empty string", "manifest required");
  assertEqual(projectCount(world), 0, "nothing written");
});

test("projects.import with mode preview stores it; projects.list reports imported", async () => {
  const world = await twoWorlds();
  await project(world, "tok-a", "plain");
  await withImportCf(world, ["shop-worker"], async () => {
    assert(!(await importCall(world, manifestOf(), { mode: "preview" })).isError, "imported");
    const listed = JSON.parse((await world.call("tok-a", "projects.list")).text) as { projects: { name: string; mode: string; imported: boolean }[] };
    assertEqual(JSON.stringify(listed.projects.map((p) => `${p.name}:${p.mode}:${p.imported}`)), JSON.stringify(["plain:production:false", "shop:preview:true"]), "imported flag");
  });
});

test("migration 0022: the unique index allows NULL import_source and blocks a duplicate within one org", () => {
  const { sqlite } = createFakeD1();
  for (const [org, acct] of [["o1", "a1"], ["o2", "a2"]]) {
    sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('${acct}', '${acct}@x.com', '${NOW}')`);
    sqlite.exec(`INSERT INTO organizations (id, name, created_at) VALUES ('${org}', '${org}', '${NOW}')`);
    sqlite.exec(`INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, created_at, updated_at) VALUES ('c-${org}', '${acct}', 'u${acct}', 'cf', 'e', 's', '${NOW}', '${NOW}')`);
  }
  const insert = (id: string, org: string, name: string, source: string | null) =>
    sqlite
      .prepare("INSERT INTO projects (id, org_id, connection_id, name, mode, import_source, created_by_account_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'production', ?, 'a1', ?, ?)")
      .run(id, org, `c-${org}`, name, source, NOW, NOW);
  insert("p1", "o1", "n1", null);
  insert("p2", "o1", "n2", null);
  insert("p3", "o1", "n3", "runtime:x");
  let blocked = false;
  try {
    insert("p4", "o1", "n4", "runtime:x");
  } catch (error) {
    blocked = /UNIQUE constraint failed/.test(String(error));
  }
  assert(blocked, "duplicate within one org is blocked");
  insert("p5", "o2", "n5", "runtime:x");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("tools tests passed");
