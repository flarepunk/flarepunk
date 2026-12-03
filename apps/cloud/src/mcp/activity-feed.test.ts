import { architecture, handleConnect } from "../connect.ts";
import { isCloudRoute } from "../allowlist.ts";
import type { Env } from "../env.ts";
import { readEvents } from "./activity-feed.ts";
import { createFakeD1, type SqliteDb } from "./fake-d1.ts";
import { sealForSession, sealInfraPurpose, SEAL_REFRESH_TOKEN } from "../session-crypto.ts";

const cases: [string, () => Promise<void> | void][] = [];
function test(name: string, fn: () => Promise<void> | void): void {
  cases.push([name, fn]);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const ORIGIN = "https://cloud.example.com";
const NOW = new Date().toISOString();
const COOKIE_A = "cookie-a";
const COOKIE_UNLINKED = "cookie-unlinked";
const COOKIE_EXPIRED = "cookie-expired";

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type Feed = {
  events: { seq: number; project: { id: string; name: string; primary_script: string | null } | null; actor_label: string | null; changes: unknown[]; summary: string }[];
  next_since: number;
  latest_seq: number;
  has_more: boolean;
};

async function setup(): Promise<{ env: Env; sqlite: SqliteDb; get(path: string, cookie?: string | null): Promise<Response> }> {
  const { db, sqlite } = createFakeD1();
  for (const [org, acct, conn] of [
    ["org-a", "acct-a", "conn-a"],
    ["org-b", "acct-b", "conn-b"],
  ] as const) {
    sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('${acct}', '${acct}@x.com', '${NOW}')`);
    sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('${org}', '${org}', '${NOW}', '${acct}')`);
    sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('${org}', '${acct}', 'owner', '${NOW}')`);
    sqlite.exec(
      `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, created_at, updated_at)
       VALUES ('${conn}', '${acct}', 'u-${acct}', 'cfa-${conn}', 'enc', 's', '${NOW}', '${NOW}')`,
    );
    sqlite.exec(
      `INSERT INTO projects (id, org_id, connection_id, name, mode, primary_script, created_by_account_id, created_at, updated_at)
       VALUES ('proj-${org}', '${org}', '${conn}', 'shop-${org}', 'preview', 'worker-${org}', '${acct}', '${NOW}', '${NOW}')`,
    );
  }
  const insertSession = async (cookie: string, linked: string | null, created = NOW, updated = NOW) =>
    sqlite
      .prepare("INSERT INTO connections (id, account_id, refresh_token, script_name, cf_connection_id, created_at, updated_at) VALUES (?, 'cfa-conn-a', ?, 'worker-org-a', ?, ?, ?)")
      .run(await sha256Hex(cookie), await sealForSession(cookie, SEAL_REFRESH_TOKEN, "rt"), linked, created, updated);
  await insertSession(COOKIE_A, "conn-a");
  await insertSession(COOKIE_UNLINKED, null);
  await insertSession(COOKIE_EXPIRED, "conn-a", "2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z");
  const env = { DB: db, OAUTH_CLIENT_ID: "id", OAUTH_CLIENT_SECRET: "secret" } as Env;
  const get = (path: string, cookie: string | null = COOKIE_A) => {
    const headers: Record<string, string> = cookie ? { cookie: `fp_connect=${cookie}` } : {};
    const url = new URL(`${ORIGIN}${path}`);
    return handleConnect(new Request(url, { headers }), url.pathname, env, {});
  };
  return { env, sqlite, get };
}

function addActivity(sqlite: SqliteDb, org: string, seq: number, extra: { project?: string | null; label?: string | null; client?: string | null; payload?: unknown; tool?: string; summary?: string } = {}): void {
  sqlite
    .prepare(
      `INSERT INTO activity (id, org_id, seq, project_id, actor_kind, actor_client_id, actor_label, event, tool, summary, payload, created_at)
       VALUES (?, ?, ?, ?, 'agent', ?, ?, 'tool.end', ?, ?, ?, ?)`,
    )
    .run(
      `${org}-${seq}`,
      org,
      seq,
      extra.project === undefined ? `proj-${org}` : extra.project,
      extra.client ?? null,
      extra.label === undefined ? "Claude" : extra.label,
      extra.tool ?? "projects.create",
      extra.summary ?? `event ${seq}`,
      extra.payload === undefined ? null : JSON.stringify(extra.payload),
      NOW,
    );
}

async function feed(response: Response): Promise<Feed> {
  assertEqual(response.status, 200, "status");
  return (await response.json()) as Feed;
}

function withNoCloudflare<T>(fn: () => Promise<T>): () => Promise<T> {
  return async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("unexpected Cloudflare call");
    }) as typeof fetch;
    try {
      return await fn();
    } finally {
      globalThis.fetch = real;
    }
  };
}

test("the two routes are allowed cloud routes", () => {
  assert(isCloudRoute("GET", "/cloud/v1/connect/activity"), "activity");
  assert(isCloudRoute("GET", "/cloud/v1/connect/projects"), "projects");
  assert(!isCloudRoute("POST", "/cloud/v1/connect/activity"), "POST not routed");
  assert(isCloudRoute("GET", "/cloud/v1/connect/orgs"), "orgs");
  assert(isCloudRoute("POST", "/cloud/v1/connect/orgs/active"), "orgs/active");
});

test("no cookie, expired and unlinked sessions give 401 on both endpoints", async () => {
  const world = await setup();
  for (const path of ["/cloud/v1/connect/activity", "/cloud/v1/connect/projects"]) {
    const none = await world.get(path, null);
    assertEqual(none.status, 401, `${path} no cookie`);
    assertEqual(await none.json(), { error: "not_connected" }, `${path} no cookie body`);
    const made = await world.get(path, "made-up");
    assertEqual(made.status, 401, `${path} made-up cookie`);
    const expired = await world.get(path, COOKIE_EXPIRED);
    assertEqual(expired.status, 401, `${path} expired`);
    assertEqual(await expired.json(), { error: "not_connected" }, `${path} expired body`);
    const unlinked = await world.get(path, COOKIE_UNLINKED);
    assertEqual(unlinked.status, 401, `${path} unlinked`);
    assertEqual(await unlinked.json(), { error: "reconnect_required" }, `${path} unlinked body`);
  }
});

test("a linked session whose Account has no membership gets reconnect_required", async () => {
  const world = await setup();
  world.sqlite.exec("DELETE FROM memberships WHERE org_id = 'org-a'");
  const response = await world.get("/cloud/v1/connect/activity");
  assertEqual(response.status, 401, "status");
  assertEqual(await response.json(), { error: "reconnect_required" }, "body");
});

test("org isolation: other org's rows and project filter return nothing, and org params are ignored", async () => {
  const world = await setup();
  addActivity(world.sqlite, "org-a", 1);
  addActivity(world.sqlite, "org-b", 1, { summary: "secret b" });
  addActivity(world.sqlite, "org-b", 2, { summary: "secret b2" });
  const all = await feed(await world.get("/cloud/v1/connect/activity"));
  assertEqual(all.events.map((event) => event.summary), ["event 1"], "only org a");
  assertEqual(all.latest_seq, 1, "latest_seq is org-wide for org a");
  const other = await feed(await world.get("/cloud/v1/connect/activity?project=proj-org-b"));
  assertEqual(other.events, [], "other org project");
  const forged = await feed(await world.get("/cloud/v1/connect/activity?org_id=org-b&org=org-b&account=acct-b"));
  assertEqual(forged.events.map((event) => event.summary), ["event 1"], "org params ignored");
  const own = await feed(await world.get("/cloud/v1/connect/activity?project=proj-org-a"));
  assertEqual(own.events.length, 1, "own project");
  assertEqual(own.events[0]!.project, { id: "proj-org-a", name: "shop-org-a", primary_script: "worker-org-a" }, "project block");
});

test("paging: since=0 tail ascending, since>0 forward with has_more, limit cap, invalid input", async () => {
  const world = await setup();
  for (let seq = 1; seq <= 120; seq++) addActivity(world.sqlite, "org-a", seq);
  const tail = await feed(await world.get("/cloud/v1/connect/activity?since=0&limit=3"));
  assertEqual(tail.events.map((event) => event.seq), [118, 119, 120], "tail ascending");
  assertEqual(tail.next_since, 120, "next_since");
  assertEqual(tail.latest_seq, 120, "latest_seq");
  assertEqual(tail.has_more, false, "first load has no has_more");
  const dflt = await feed(await world.get("/cloud/v1/connect/activity"));
  assertEqual(dflt.events.length, 50, "default limit");
  const capped = await feed(await world.get("/cloud/v1/connect/activity?since=1&limit=500"));
  assertEqual(capped.events.length, 100, "limit capped at 100");
  assertEqual(capped.events[0]!.seq, 2, "starts after since");
  assertEqual(capped.has_more, true, "has_more");
  assertEqual(capped.next_since, 101, "next_since");
  const last = await feed(await world.get("/cloud/v1/connect/activity?since=101&limit=100"));
  assertEqual(last.events.length, 19, "rest");
  assertEqual(last.has_more, false, "no more");
  const caughtUp = await feed(await world.get("/cloud/v1/connect/activity?since=120"));
  assertEqual(caughtUp.events, [], "nothing new");
  assertEqual(caughtUp.next_since, 120, "next_since stays");
  for (const query of ["since=-1", "since=abc", "since=1.5", "limit=0", "limit=-2", "limit=x", "project="]) {
    const bad = await world.get(`/cloud/v1/connect/activity?${query}`);
    assertEqual(bad.status, 400, query);
    assertEqual(await bad.json(), { error: "invalid_input" }, `${query} body`);
  }
});

test("since beyond latest_seq returns empty with latest_seq", async () => {
  const world = await setup();
  addActivity(world.sqlite, "org-a", 1);
  addActivity(world.sqlite, "org-a", 2);
  const reset = await feed(await world.get("/cloud/v1/connect/activity?since=50"));
  assertEqual(reset.events, [], "events");
  assertEqual(reset.latest_seq, 2, "latest_seq");
  assertEqual(reset.has_more, false, "has_more");
});

test("redaction keeps kind/op/id only (max 20), normalises legacy project.create, drops payload keys", async () => {
  const world = await setup();
  const many = Array.from({ length: 25 }, (_, index) => ({ kind: "resource", op: "attach", id: `r${index}`, name: "leak", connection_id: "conn-a" }));
  addActivity(world.sqlite, "org-a", 1, {
    payload: { changes: [{ kind: "preview", op: "update", id: "pv", url: "x", name: "y" }], deployment_id: "dep-1", connection_id: "conn-a" },
  });
  addActivity(world.sqlite, "org-a", 2, { payload: { changes: [{ kind: "project.create", id: "p1", name: "shop", mode: "preview", primary_script: "w", connection_id: "c" }] } });
  addActivity(world.sqlite, "org-a", 3, { payload: { changes: many } });
  addActivity(world.sqlite, "org-a", 4, { payload: { changes: [{ kind: "resource" }, "junk", { id: "x" }, { kind: "resource", op: "detach", id: "ok" }] } });
  addActivity(world.sqlite, "org-a", 5, { payload: { counts: 3 } });
  const result = await feed(await world.get("/cloud/v1/connect/activity"));
  assertEqual(result.events[0]!.changes, [{ kind: "preview", op: "update", id: "pv" }], "kind/op/id only");
  assertEqual(result.events[1]!.changes, [{ kind: "project", op: "create", id: "p1" }], "legacy normalised");
  assertEqual(result.events[2]!.changes.length, 20, "capped at 20");
  assertEqual(result.events[2]!.changes[0], { kind: "resource", op: "attach", id: "r0" }, "first of many");
  assertEqual(result.events[3]!.changes, [{ kind: "resource", op: "detach", id: "ok" }], "malformed entries dropped");
  assertEqual(result.events[4]!.changes, [], "no changes");
  const text = JSON.stringify(result);
  for (const leaked of ["dep-1", "conn-a", "leak", "payload", "org_id", "actor_account_id", "actor_client_id"]) assert(!text.includes(leaked), `leaked ${leaked}`);
});

test("actor_label falls back to oauth_clients.name, is cut to 60 and stripped of control characters", async () => {
  const world = await setup();
  world.sqlite.exec(`INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ('c1', 'Fallback Client', '[]', '${NOW}')`);
  addActivity(world.sqlite, "org-a", 1, { label: null, client: "c1" });
  addActivity(world.sqlite, "org-a", 2, { label: `A\u0000B\u001b[31m${"x".repeat(100)}`, client: "c1" });
  addActivity(world.sqlite, "org-a", 3, { label: null, client: null });
  addActivity(world.sqlite, "org-a", 4, { label: "Stored", client: "c1" });
  const result = await feed(await world.get("/cloud/v1/connect/activity"));
  assertEqual(result.events[0]!.actor_label, "Fallback Client", "fallback");
  const cut = result.events[1]!.actor_label!;
  assertEqual(cut.length, 60, "cut at 60");
  assert(cut.startsWith("AB[31m"), `control chars stripped: ${cut}`);
  assertEqual(result.events[2]!.actor_label, null, "no label no client");
  assertEqual(result.events[3]!.actor_label, "Stored", "stored label wins");
});

test("/projects is org-scoped with resources and managed previews", async () => {
  const world = await setup();
  const seed = (org: string, conn: string, id: string) => {
    world.sqlite.exec(
      `INSERT INTO project_resources (id, org_id, project_id, connection_id, kind, cloudflare_id, label, created_at)
       VALUES ('res-${id}', '${org}', 'proj-${org}', '${conn}', 'd1', 'cf-${id}', 'db ${id}', '${NOW}')`,
    );
    world.sqlite.exec(
      `INSERT INTO project_previews (id, org_id, project_id, connection_id, worker, name, cloudflare_id, url, created_at, updated_at)
       VALUES ('pv-${id}', '${org}', 'proj-${org}', '${conn}', 'w', 'fp-${id}', 'cfid-${id}', 'https://${id}.example.dev', '${NOW}', '${NOW}')`,
    );
    world.sqlite.exec(
      `INSERT INTO project_previews (id, org_id, project_id, connection_id, worker, name, created_at, updated_at)
       VALUES ('pv-unstamped-${id}', '${org}', 'proj-${org}', '${conn}', 'w', 'fp-unstamped-${id}', '${NOW}', '${NOW}')`,
    );
  };
  seed("org-a", "conn-a", "a");
  seed("org-b", "conn-b", "b");
  const response = await world.get("/cloud/v1/connect/projects?org_id=org-b");
  assertEqual(response.status, 200, "status");
  assertEqual(
    await response.json(),
    {
      projects: [
        {
          id: "proj-org-a",
          name: "shop-org-a",
          mode: "preview",
          primary_script: "worker-org-a",
          resources: [{ id: "res-a", kind: "d1", label: "db a", cloudflare_id: "cf-a" }],
          previews: [{ id: "pv-a", name: "fp-a", url: "https://a.example.dev" }],
        },
      ],
    },
    "org a only",
  );
});

test("neither endpoint calls Cloudflare, and polling leaves the session updated_at alone", async () => {
  await withNoCloudflare(async () => {
    const world = await setup();
    addActivity(world.sqlite, "org-a", 1);
    const before = world.sqlite.prepare("SELECT updated_at FROM connections WHERE cf_connection_id = 'conn-a' AND created_at = ?").get(NOW) as { updated_at: string };
    assertEqual((await world.get("/cloud/v1/connect/activity")).status, 200, "activity");
    assertEqual((await world.get("/cloud/v1/connect/projects")).status, 200, "projects");
    const after = world.sqlite.prepare("SELECT updated_at FROM connections WHERE cf_connection_id = 'conn-a' AND created_at = ?").get(NOW) as { updated_at: string };
    assertEqual(after.updated_at, before.updated_at, "updated_at untouched");
  })();
  await withNoCloudflare(async () => {
    const world = await setup();
    await world.get("/cloud/v1/connect/activity", null);
    await world.get("/cloud/v1/connect/projects", COOKIE_UNLINKED);
  })();
});

test("architecture?fresh=1 rescans only when the cached map is older than 30 s", async () => {
  const world = await setup();
  const connectionId = await sha256Hex(COOKIE_A);
  const document = { graphVersion: 6, workers: [], urls: [], routes: [], databases: [] };
  const sealed = await sealForSession(COOKIE_A, sealInfraPurpose("worker-org-a"), JSON.stringify(document));
  const seedCache = (fetchedAt: string) =>
    world.sqlite
      .prepare(
        `INSERT OR REPLACE INTO infra_cache (connection_id, account_id, script_name, map_fetched_at, health_fetched_at, document_json)
         VALUES (?, 'cfa-conn-a', 'worker-org-a', ?, ?, ?)`,
      )
      .run(connectionId, fetchedAt, fetchedAt, sealed);
  const now = Date.parse("2026-06-01T12:00:00.000Z");
  const real = globalThis.fetch;
  let scans = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/oauth2/token")) return Response.json({ access_token: "at", expires_in: 3600 });
    if (url.includes("/workers/scripts?")) scans += 1;
    return Response.json({ success: true, result: [], result_info: { total_count: 0 } });
  }) as typeof fetch;
  try {
    const call = (query: string) => architecture(new Request(`${ORIGIN}/cloud/v1/connect/architecture${query}`, { headers: { cookie: `fp_connect=${COOKIE_A}` } }), world.env, undefined, now);
    seedCache(new Date(now - 10_000).toISOString());
    assertEqual((await call("?fresh=1")).status, 200, "status young");
    assertEqual(scans, 0, "10 s old: no rescan");
    assertEqual((await call("")).status, 200, "status plain");
    seedCache(new Date(now - 45_000).toISOString());
    await call("");
    assertEqual(scans, 0, "45 s old without fresh: cache");
    const fresh = await call("?fresh=1");
    assertEqual(fresh.status, 200, "status stale");
    assert(scans > 0, "45 s old with fresh: rescanned");
    const afterFresh = scans;
    await call("?fresh=1");
    assertEqual(scans, afterFresh, "second fresh call within 30 s of the rescan uses the cache");
    const row = world.sqlite.prepare("SELECT map_fetched_at FROM infra_cache WHERE connection_id = ?").get(connectionId) as { map_fetched_at: string };
    assert(Date.parse(row.map_fetched_at) > now - 1000, "cache rewritten");
  } finally {
    globalThis.fetch = real;
  }
});

test("readEvents is the shared redacting reader: ascending pages, newest tail for since=0, no Cloudflare call", withNoCloudflare(async () => {
  const world = await setup();
  const { db } = { db: world.env.DB };
  for (let seq = 1; seq <= 5; seq++) {
    addActivity(world.sqlite, "org-a", seq, { label: "  Claude\u0007  ", client: "client-x", payload: { changes: [{ kind: "d1", op: "attach", id: "x", secret: "nope" }], token: "t" } });
  }
  addActivity(world.sqlite, "org-b", 6);
  const tail = await readEvents(db, undefined, "org-a", 0, 2);
  assertEqual(tail.events.map((event) => event.seq), [4, 5], "tail");
  assertEqual(tail.hasMore, false, "tail never has_more");
  const page = await readEvents(db, undefined, "org-a", 1, 2);
  assertEqual([page.events.map((event) => event.seq), page.hasMore], [[2, 3], true], "forward page");
  assertEqual(page.events[0]!.actor_label, "Claude", "label cleaned");
  assertEqual(page.events[0]!.changes, [{ kind: "d1", op: "attach", id: "x" }], "changes redacted");
  assertEqual(Object.keys(page.events[0]!).sort(), ["actor_kind", "actor_label", "changes", "created_at", "event", "project", "seq", "summary", "tool"], "no org or client ids");
  assertEqual((await readEvents(db, undefined, "org-a", 5, 10)).events, [], "nothing after latest");
}));

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("activity-feed tests passed");
