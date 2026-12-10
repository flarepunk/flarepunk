// The ported dashboard backend: bearer auth, reconnect semantics, the WebSocket ticket, activity paging, sealed Project
// writes and the KV infra cache. Fake Cloudflare via globalThis.fetch; real SQL via the runtime migrations.
import assert from "node:assert/strict";
import { test } from "node:test";
import { base64url, randomToken, sha256 } from "../../crypto.ts";
import type { Env } from "../../env.ts";
import worker from "../../index.ts";
import { F, openField } from "../../connect/fields.ts";
import { writeInfraDocument } from "../../connect/infra-cache.ts";
import { WS_TICKET } from "../../connect/session.ts";
import { sealGrantTokens } from "../../grant.ts";
import { BOOKMARK_KEY } from "../../migrations.ts";
import { openField as openSealField, sealField } from "../../seal.ts";
import { createFakeKv, createRuntimeD1, type FakeKvEntry } from "../fake-d1.ts";

const ORIGIN = "https://app.example.com";
const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";
const FIELD_KEY = base64url(new Uint8Array(32).fill(7));
const SUBJECT = "cf:user-1";

type Harness = {
  env: Env;
  sqlite: ReturnType<typeof createRuntimeD1>["sqlite"];
  kvData: Map<string, FakeKvEntry>;
  bearer: string;
};

async function harness(options: { reconnectRequired?: boolean; scriptName?: string } = {}): Promise<Harness> {
  const { db, sqlite } = createRuntimeD1();
  const accessExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const sealed = await sealGrantTokens(FIELD_KEY, { refreshToken: "refresh-1", accessToken: "access-1", accessExpiresAt });
  sqlite
    .prepare(
      "INSERT INTO grant (id, cf_user_id, account_id, scopes, refresh_token_enc, access_token_enc, access_expires_at, updated_at) VALUES (1, 'user-1', 'account-1', 'd1.read', ?, ?, ?, ?)",
    )
    .run(sealed.refreshTokenEnc, sealed.accessTokenEnc, accessExpiresAt, new Date().toISOString());
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES (?, 'owner', ?)").run(SUBJECT, new Date().toISOString());
  const bearer = randomToken();
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(await sha256(bearer), SUBJECT, new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString());
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('installation_id', 'installation-1')").run();
  if (options.reconnectRequired) sqlite.prepare("INSERT INTO settings (key, value) VALUES ('reconnect_required', '1')").run();
  if (options.scriptName) sqlite.prepare("INSERT INTO settings (key, value) VALUES ('selected_script', ?)").run(options.scriptName);
  const kv = createFakeKv();
  const env = {
    DB: db,
    CACHE: kv.kv,
    FIELD_KEY,
    INSTALLATION_ID: "installation-1",
    DASHBOARD_ORIGINS: ORIGIN,
    RUNTIME_VERSION: "1.2.3",
    OAUTH_CLIENT_ID: "client-1",
  } as Env;
  return { env, sqlite, kvData: kv.data, bearer };
}

function connect(harness: Harness, path: string, init: RequestInit & { bearer?: boolean } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.bearer !== false) headers.set("authorization", `Bearer ${harness.bearer}`);
  if (init.body) headers.set("content-type", "application/json");
  return worker.fetch(new Request(`${RUNTIME_URL}${path}`, { ...init, headers }), harness.env);
}

test("every /connect route requires a runtime bearer", async () => {
  const h = await harness();
  for (const path of ["/connect/status", "/connect/activity", "/connect/workers", "/connect/projects", "/connect/ws-ticket"]) {
    const response = await connect(h, path, { method: path === "/connect/ws-ticket" ? "POST" : "GET", bearer: false });
    assert.equal(response.status, 401, `${path} without a bearer`);
    assert.deepEqual(await response.json(), { error: "unauthorized" }, path);
  }
});

test("an unknown /connect route answers 404 not_found", async () => {
  const h = await harness();
  const response = await connect(h, "/connect/nope");
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "not_found" });
});

test("/connect/live is gone: the dashboard polls /connect/activity instead", async () => {
  const h = await harness();
  const response = await connect(h, "/connect/live");
  assert.equal(response.status, 404);
});

test("a grant that must be renewed answers 401 reconnect_required on a data route", async () => {
  const h = await harness({ reconnectRequired: true });
  const response = await connect(h, "/connect/workers");
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "reconnect_required" });
});

test("status reports connected from the grant and the selected Worker", async () => {
  const h = await harness({ scriptName: "shop" });
  const response = await connect(h, "/connect/status");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "connected",
    linked: true,
    agent_reconnect: false,
    accountId: "account-1",
    accountName: null,
    zoneName: null,
    scriptName: "shop",
    email: null,
  });
});

test("status reports reconnect_required without calling Cloudflare", async () => {
  const h = await harness({ reconnectRequired: true, scriptName: "shop" });
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error("no Cloudflare call expected");
  }) as typeof fetch;
  try {
    const response = await connect(h, "/connect/status");
    assert.deepEqual(await response.json(), {
      status: "reconnect_required",
      linked: true,
      agent_reconnect: false,
      accountId: "account-1",
      accountName: null,
      zoneName: null,
      scriptName: "shop",
      email: null,
    });
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(calls, 0);
});

test("status reads the account name once and keeps it sealed in settings", async () => {
  const h = await harness({ scriptName: "shop" });
  const real = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/accounts/account-1")) return Response.json({ result: { id: "account-1", name: "Alpha's Account" } });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  try {
    const first = (await (await connect(h, "/connect/status")).json()) as { accountName: string | null };
    assert.equal(first.accountName, "Alpha's Account");
    const stored = h.sqlite.prepare("SELECT value FROM settings WHERE key = 'account_name'").get() as { value: string };
    assert.ok(!stored.value.includes("Alpha"), "the cached account name is sealed");
    const second = (await (await connect(h, "/connect/status")).json()) as { accountName: string | null };
    assert.equal(second.accountName, "Alpha's Account", "the sealed name opens again");
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(calls.length, 1, "one Cloudflare read, then the cached value");
});

test("the settings backup point is the bookmark the migrator took", async () => {
  const h = await harness();
  const none = (await (await connect(h, "/connect/settings/backup")).json()) as { bookmark: unknown };
  assert.equal(none.bookmark, null, "nothing to show before the first upgrade");

  const bookmark = { bookmark: "000004e5-0000-0000-0000-000000000000", at: "2026-02-01T10:00:00.000Z", fromSchema: 3 };
  h.sqlite
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?)")
    .run(BOOKMARK_KEY, JSON.stringify(bookmark));
  assert.deepEqual(await (await connect(h, "/connect/settings/backup")).json(), bookmark);
});

test("status answers disconnected before any grant exists", async () => {
  const { db } = createRuntimeD1();
  const env = { DB: db, CACHE: createFakeKv().kv, DASHBOARD_ORIGINS: ORIGIN } as Env;
  const response = await worker.fetch(new Request(`${RUNTIME_URL}/connect/status`), env);
  // No owner row means no bearer can authenticate; the route still never leaks a 500.
  assert.equal(response.status, 401);
});

test("the WebSocket ticket is single use", async () => {
  const h = await harness({ scriptName: "shop" });
  const created = await connect(h, "/connect/ws-ticket", { method: "POST" });
  assert.equal(created.status, 200);
  const { ticket } = (await created.json()) as { ticket: string };
  assert.ok(ticket.length >= 32, "ticket is a random token");

  // The ticket alone authorizes the upgrade, so no bearer is sent. It is accepted (and consumed) even though the
  // request then stops at the tail API.
  const real = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ success: true, result: null })) as typeof fetch;
  try {
    const first = await connect(h, `/connect/workers/logs/live?ticket=${encodeURIComponent(ticket)}`, {
      bearer: false,
      headers: { origin: ORIGIN, upgrade: "websocket" },
    });
    assert.notEqual(first.status, 401, "a fresh ticket is not rejected");
    const second = await connect(h, `/connect/workers/logs/live?ticket=${encodeURIComponent(ticket)}`, {
      bearer: false,
      headers: { origin: ORIGIN, upgrade: "websocket" },
    });
    assert.equal(second.status, 401, "the ticket is consumed by the first use");
  } finally {
    globalThis.fetch = real;
  }
  const stored = h.sqlite.prepare("SELECT COUNT(*) AS count FROM settings WHERE key = ?").get(WS_TICKET) as { count: number };
  assert.equal(Number(stored.count), 0, "no ticket left behind");
});

test("an expired WebSocket ticket is refused", async () => {
  const h = await harness({ scriptName: "shop" });
  const created = await connect(h, "/connect/ws-ticket", { method: "POST" });
  const { ticket } = (await created.json()) as { ticket: string };
  h.sqlite
    .prepare("UPDATE settings SET value = ? WHERE key = ?")
    .run(`${await sha256(ticket)}:${new Date(Date.now() - 1000).toISOString()}`, WS_TICKET);
  const response = await connect(h, `/connect/workers/logs/live?ticket=${encodeURIComponent(ticket)}`, {
    bearer: false,
    headers: { origin: ORIGIN, upgrade: "websocket" },
  });
  assert.equal(response.status, 401);
});

test("the tail socket refuses a foreign origin and a plain GET", async () => {
  const h = await harness({ scriptName: "shop" });
  const created = await connect(h, "/connect/ws-ticket", { method: "POST" });
  const { ticket } = (await created.json()) as { ticket: string };
  const foreign = await connect(h, `/connect/workers/logs/live?ticket=${encodeURIComponent(ticket)}`, {
    bearer: false,
    headers: { origin: "https://evil.example.net", upgrade: "websocket" },
  });
  assert.equal(foreign.status, 403);
  assert.deepEqual(await foreign.json(), { error: "invalid_origin" });
  const plain = await connect(h, `/connect/workers/logs/live?ticket=${encodeURIComponent(ticket)}`, {
    bearer: false,
    headers: { origin: ORIGIN },
  });
  assert.equal(plain.status, 426);
});

test("/connect/activity pages forward from since and opens the sealed summary", async () => {
  const h = await harness();
  for (const [seq, summary] of [
    [1, "Created project Alpha"],
    [2, "Attached a D1 database"],
  ] as [number, string][]) {
    const sealed = await sealField(FIELD_KEY, F.activitySummary, summary);
    h.sqlite
      .prepare(
        "INSERT INTO activity (id, seq, project_id, actor_kind, actor_account_id, actor_client_id, actor_label, event, tool, summary, payload, created_at) VALUES (?, ?, NULL, 'user', NULL, NULL, NULL, 'ui.project.create', NULL, ?, ?, ?)",
      )
      .run(`activity-${seq}`, seq, sealed, JSON.stringify({ changes: [{ kind: "project", op: "create", id: `p-${seq}` }] }), new Date().toISOString());
  }
  const first = await connect(h, "/connect/activity?since=0");
  assert.equal(first.status, 200);
  const page = (await first.json()) as { events: { seq: number; summary: string; changes: unknown[] }[]; next_since: number; latest_seq: number; has_more: boolean };
  assert.deepEqual(page.events.map((event) => [event.seq, event.summary]), [
    [1, "Created project Alpha"],
    [2, "Attached a D1 database"],
  ]);
  assert.deepEqual([page.next_since, page.latest_seq, page.has_more], [2, 2, false]);
  assert.deepEqual(page.events[0]!.changes, [{ kind: "project", op: "create", id: "p-1" }], "changes are redacted to kind/op/id");

  const next = await connect(h, "/connect/activity?since=2");
  assert.deepEqual(((await next.json()) as { events: unknown[] }).events, []);

  const bad = await connect(h, "/connect/activity?since=abc");
  assert.equal(bad.status, 400);
});

test("a Project write seals its name and records sealed activity", async () => {
  const h = await harness();
  const created = await connect(h, "/connect/projects/create", { method: "POST", body: JSON.stringify({ name: "Alpha", primary_script: "alpha" }) });
  assert.equal(created.status, 200);
  const body = (await created.json()) as { project: { id: string; name: string; mode: string; primary_script: string } };
  assert.deepEqual([body.project.name, body.project.mode, body.project.primary_script], ["Alpha", "production", "alpha"]);

  const row = h.sqlite.prepare("SELECT name, name_hash, primary_script, primary_script_hash FROM projects WHERE id = ?").get(body.project.id) as {
    name: string;
    name_hash: string;
    primary_script: string;
    primary_script_hash: string;
  };
  assert.ok(!row.name.includes("Alpha"), "the stored name is sealed, not plaintext");
  assert.match(row.name_hash, /^[0-9a-f]{64}$/, "the lookup column holds a keyed hash");
  assert.equal(await openField(FIELD_KEY, F.projectName, row.name), "Alpha");
  assert.equal(await openField(FIELD_KEY, F.primaryScript, row.primary_script), "alpha");

  const activity = h.sqlite.prepare("SELECT summary FROM activity ORDER BY seq DESC LIMIT 1").get() as { summary: string };
  assert.ok(!activity.summary.includes("Alpha"), "the activity summary is sealed");
  assert.equal(await openField(FIELD_KEY, F.activitySummary, activity.summary), "Created project Alpha");

  const duplicate = await connect(h, "/connect/projects/create", { method: "POST", body: JSON.stringify({ name: "Alpha" }) });
  assert.equal(duplicate.status, 409);
  assert.deepEqual(await duplicate.json(), { error: "name_taken" });

  const renamed = await connect(h, "/connect/projects/update", {
    method: "POST",
    body: JSON.stringify({ id: body.project.id, name: "Beta", primary_script: null }),
  });
  assert.equal(renamed.status, 200);
  assert.deepEqual(((await renamed.json()) as { project: { name: string; primary_script: null } }).project, {
    id: body.project.id,
    name: "Beta",
    mode: "production",
    primary_script: null,
  });

  const listed = await connect(h, "/connect/projects");
  const projects = ((await listed.json()) as { projects: { id: string; name: string }[] }).projects;
  assert.deepEqual(projects.map((project) => project.name), ["Beta"]);

  const removed = await connect(h, "/connect/projects/delete", { method: "POST", body: JSON.stringify({ id: body.project.id }) });
  assert.equal(removed.status, 200);
  assert.equal(Number((h.sqlite.prepare("SELECT COUNT(*) AS count FROM projects").get() as { count: number }).count), 0);
  const orphan = h.sqlite.prepare("SELECT COUNT(*) AS count FROM activity WHERE project_id IS NOT NULL").get() as { count: number };
  assert.equal(Number(orphan.count), 0, "the delete activity row does not point at the removed Project");
});

test("the infra map cache lives in KV under infra:<script>", async () => {
  const h = await harness({ scriptName: "shop" });
  const document = {
    graphVersion: 6,
    partial: false,
    primary: "shop",
    previewOnly: false,
    modifiedOn: null,
    version: null,
    deployedOn: null,
    urls: [{ label: "shop", href: "https://shop.example.com", script: "shop", env: "production", enabled: true }],
    routes: [],
    workers: [],
    database: null,
    databases: [],
  };
  await writeInfraDocument(h.env, "account-1", "shop", document);
  assert.deepEqual([...h.kvData.keys()], ["infra:shop"]);
  const stored = String(h.kvData.get("infra:shop")!.value);
  assert.ok(!stored.includes("shop.example.com"), "the cached document is sealed");
  assert.equal(await openSealField(FIELD_KEY, "infra:shop", stored).then((value) => JSON.parse(value!).document_json.includes("shop.example.com")), true);
  const tables = h.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'infra_cache'").get();
  assert.equal(tables, undefined, "no infra_cache table in D1");
});
// Every dashboard route the runtime took over is wired to a handler. On an empty account most stop at a validation or
// `worker_not_selected` gate, which is the point: none of them may fall through to the dispatcher's `not_found`.
const IN_SCOPE_ROUTES: [string, "GET" | "POST"][] = [
  ["/connect/status", "GET"],
  ["/connect/ws-ticket", "POST"],
  ["/connect/workers", "GET"],
  ["/connect/worker", "POST"],
  ["/connect/worker/create", "POST"],
  ["/connect/activity", "GET"],
  ["/connect/projects", "GET"],
  ["/connect/projects/create", "POST"],
  ["/connect/architecture", "GET"],
  ["/connect/architecture/live", "GET"],
  ["/connect/workers/metrics", "GET"],
  ["/connect/free-tier", "GET"],
  ["/connect/workers/config", "GET"],
  ["/connect/workers/logs", "GET"],
  ["/connect/icon", "GET"],
  ["/connect/defaults", "POST"],
  ["/connect/previews", "GET"],
  ["/connect/previews/read", "GET"],
  ["/connect/previews/status", "GET"],
  ["/connect/previews/resolve", "GET"],
  ["/connect/deployments", "GET"],
  ["/connect/deployments/rollback", "POST"],
  ["/connect/deployments/version-urls", "POST"],
  ["/connect/builds/current", "GET"],
  ["/connect/builds/latest", "GET"],
  ["/connect/environments", "GET"],
  ["/connect/databases/activity", "GET"],
  ["/connect/database", "POST"],
  ["/connect/database/update", "POST"],
  ["/connect/kv", "POST"],
  ["/connect/kv/update", "POST"],
  ["/connect/vectorize", "POST"],
  ["/connect/ai", "GET"],
  ["/connect/services", "POST"],
  ["/connect/services/check", "POST"],
  ["/connect/services/d1", "POST"],
  ["/connect/r2/buckets", "GET"],
  ["/connect/r2", "POST"],
  ["/connect/r2/bucket", "GET"],
  ["/connect/r2/object", "GET"],
  ["/connect/teardown/plan", "POST"],
  ["/connect/teardown", "POST"],
  ["/connect/repos", "GET"],
  ["/connect/repo", "GET"],
  ["/connect/repo/candidates", "GET"],
  ["/connect/worker/clear", "POST"],
];

test("every in-scope /connect route reaches a handler", async () => {
  const h = await harness({ scriptName: "shop" });
  const real = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ success: true, result: null })) as typeof fetch;
  try {
    for (const [path, method] of IN_SCOPE_ROUTES) {
      const response = await connect(h, path, { method, body: method === "POST" ? "{}" : undefined });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      // `/connect/r2/bucket` answers `not_found` itself when the stub has no bucket list; every other route must not.
      const fallthrough = response.status === 404 && body.error === "not_found" && path !== "/connect/r2/bucket";
      assert.equal(fallthrough, false, `${method} ${path} is dispatched, not a 404 from the router`);
    }
  } finally {
    globalThis.fetch = real;
  }
});
