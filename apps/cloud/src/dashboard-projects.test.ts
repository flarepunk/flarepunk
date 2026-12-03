import { handleConnect } from "./connect.ts";
import { isCloudRoute } from "./allowlist.ts";
import type { Env } from "./env.ts";
import { createFakeD1, projectHash, projectOpen, type SqliteDb } from "./mcp/fake-d1.ts";
import { sealForSession, SEAL_REFRESH_TOKEN } from "./session-crypto.ts";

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
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const COOKIE_A = "cookie-a";
const COOKIE_B = "cookie-b";
const COOKIE_MEMBER = "cookie-member";
const COOKIE_UNLINKED = "cookie-unlinked";

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type World = {
  env: Env;
  sqlite: SqliteDb;
  post(path: string, body: Record<string, unknown>, cookie?: string): Promise<Response>;
  list(cookie?: string): Promise<{ projects: { id: string; name: string; primary_script: string | null }[] }>;
};

async function setup(key: string | null = KEY): Promise<World> {
  const { db, sqlite } = createFakeD1();
  for (const [org, acct, conn, cfa] of [
    ["org-a", "acct-a", "conn-a", "cfa-a"],
    ["org-b", "acct-b", "conn-b", "cfa-b"],
  ] as const) {
    sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('${acct}', '${acct}@x.com', '${NOW}')`);
    sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('${org}', '${org}', '${NOW}', '${acct}')`);
    sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('${org}', '${acct}', 'owner', '${NOW}')`);
    sqlite.exec(
      `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, created_at, updated_at)
       VALUES ('${conn}', '${acct}', 'u-${acct}', '${cfa}', 'enc', 's', '${NOW}', '${NOW}')`,
    );
  }
  // A member (not owner) of org-a, signed in with their own connection to the same Cloudflare account.
  sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('acct-m', 'm@x.com', '${NOW}')`);
  sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org-m', 'org-m', '${NOW}', 'acct-m')`);
  sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-m', 'acct-m', 'owner', '${NOW}')`);
  sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-a', 'acct-m', 'member', '${NOW}')`);
  sqlite.exec(
    `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, created_at, updated_at)
     VALUES ('conn-m', 'acct-m', 'u-m', 'cfa-a', 'enc', 's', '${NOW}', '${NOW}')`,
  );
  const insertSession = async (cookie: string, linked: string | null, account: string, activeOrg: string | null = null) =>
    sqlite
      .prepare("INSERT INTO connections (id, account_id, refresh_token, cf_connection_id, active_org_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(await sha256Hex(cookie), account, await sealForSession(cookie, SEAL_REFRESH_TOKEN, "rt"), linked, activeOrg, NOW, NOW);
  await insertSession(COOKIE_A, "conn-a", "cfa-a");
  await insertSession(COOKIE_B, "conn-b", "cfa-b");
  await insertSession(COOKIE_MEMBER, "conn-m", "cfa-a", "org-a");
  await insertSession(COOKIE_UNLINKED, null, "cfa-a");
  const env = { DB: db, OAUTH_CLIENT_ID: "id", OAUTH_CLIENT_SECRET: "secret", TOKEN_ENCRYPTION_KEY: key ?? undefined } as Env;
  const call = (method: string, path: string, body: Record<string, unknown>, cookie: string) => {
    const url = new URL(`${ORIGIN}${path}`);
    return handleConnect(new Request(url, { method, headers: { cookie: `fp_connect=${cookie}` } }), url.pathname, env, body);
  };
  return {
    env,
    sqlite,
    post: (path, body, cookie = COOKIE_A) => call("POST", path, body, cookie),
    list: async (cookie = COOKIE_A) => (await (await call("GET", "/cloud/v1/connect/projects", {}, cookie)).json()) as never,
  };
}

const CREATE = "/cloud/v1/connect/projects/create";
const UPDATE = "/cloud/v1/connect/projects/update";
const DELETE = "/cloud/v1/connect/projects/delete";

test("routes are allowlisted as POST only", () => {
  for (const path of [CREATE, UPDATE, DELETE]) {
    assert(isCloudRoute("POST", path), `${path} allowed`);
    assert(!isCloudRoute("GET", path), `${path} GET refused`);
  }
});

test("create seals the row, records a user activity, and shows in the list", async () => {
  const world = await setup();
  const response = await world.post(CREATE, { name: "Shop", primary_script: "shop-web" });
  assertEqual(response.status, 200, "status");
  const { project } = (await response.json()) as { project: { id: string; name: string; mode: string; primary_script: string } };
  assertEqual([project.name, project.mode, project.primary_script], ["Shop", "production", "shop-web"], "returned project");
  const row = world.sqlite.prepare("SELECT org_id, connection_id, name, name_hash, primary_script FROM projects WHERE id = ?").get(project.id) as Record<string, string>;
  assertEqual([row.org_id, row.connection_id], ["org-a", "conn-a"], "org and connection from the session");
  assert(row.name !== "Shop" && row.name.startsWith("p1."), "name sealed at rest");
  assertEqual(projectOpen(KEY, "projects.name", row.name), "Shop", "name opens");
  assertEqual(row.name_hash, projectHash(KEY, "projects.name", "Shop"), "keyed name hash");
  assert(row.primary_script !== "shop-web", "worker sealed at rest");
  const activity = world.sqlite.prepare("SELECT actor_kind, actor_account_id, actor_client_id, event, tool, project_id FROM activity WHERE org_id = 'org-a'").all() as Record<string, unknown>[];
  assertEqual(activity, [{ actor_kind: "user", actor_account_id: "acct-a", actor_client_id: null, event: "ui.project.create", tool: null, project_id: project.id }], "activity row");
  const listed = await world.list();
  assertEqual(listed.projects.map((item) => [item.name, item.primary_script]), [["Shop", "shop-web"]], "listed");
});

test("create refuses a duplicate name in the org, but another org may use it", async () => {
  const world = await setup();
  assertEqual((await world.post(CREATE, { name: "Shop" })).status, 200, "first");
  const duplicate = await world.post(CREATE, { name: "Shop" });
  assertEqual([duplicate.status, ((await duplicate.json()) as { error: string }).error], [409, "name_taken"], "duplicate");
  assertEqual((await world.post(CREATE, { name: "Shop" }, COOKIE_B)).status, 200, "other org");
});

test("create validates input", async () => {
  const world = await setup();
  for (const body of [{}, { name: "  " }, { name: "x".repeat(101) }, { name: "ok", primary_script: "Bad Name!" }, { name: "ok", primary_script: 7 }]) {
    assertEqual((await world.post(CREATE, body)).status, 400, `invalid ${JSON.stringify(body).slice(0, 40)}`);
  }
});

test("update renames and sets the primary Worker; no-op returns the project unchanged", async () => {
  const world = await setup();
  const { project } = (await (await world.post(CREATE, { name: "Shop" })).json()) as { project: { id: string } };
  const renamed = await world.post(UPDATE, { id: project.id, name: "Store" });
  assertEqual(((await renamed.json()) as { project: { name: string } }).project.name, "Store", "renamed");
  const scripted = await world.post(UPDATE, { id: project.id, primary_script: "store-web" });
  assertEqual(((await scripted.json()) as { project: { primary_script: string } }).project.primary_script, "store-web", "worker set");
  const cleared = await world.post(UPDATE, { id: project.id, primary_script: null });
  assertEqual(((await cleared.json()) as { project: { primary_script: string | null } }).project.primary_script, null, "worker cleared");
  const before = (world.sqlite.prepare("SELECT COUNT(*) AS n FROM activity").get() as { n: number }).n;
  assertEqual((await world.post(UPDATE, { id: project.id, name: "Store" })).status, 200, "no-op ok");
  assertEqual((world.sqlite.prepare("SELECT COUNT(*) AS n FROM activity").get() as { n: number }).n, before, "no-op writes no activity");
  const row = world.sqlite.prepare("SELECT name_hash FROM projects WHERE id = ?").get(project.id) as { name_hash: string };
  assertEqual(row.name_hash, projectHash(KEY, "projects.name", "Store"), "hash follows rename");
  assertEqual((await world.list()).projects.map((item) => item.name), ["Store"], "list shows rename");
});

test("update refuses a taken name, unknown ids, and another org's project", async () => {
  const world = await setup();
  const a = ((await (await world.post(CREATE, { name: "One" })).json()) as { project: { id: string } }).project;
  await world.post(CREATE, { name: "Two" });
  assertEqual((await world.post(UPDATE, { id: a.id, name: "Two" })).status, 409, "taken");
  assertEqual((await world.post(UPDATE, { id: "nope", name: "Three" })).status, 404, "unknown");
  assertEqual((await world.post(UPDATE, { id: a.id, name: "Mine" }, COOKIE_B)).status, 404, "other org cannot see it");
  assertEqual((await world.post(UPDATE, { id: a.id })).status, 400, "nothing to change");
});

test("delete removes the project and its rows; the activity feed keeps a project-less row", async () => {
  const world = await setup();
  const { project } = (await (await world.post(CREATE, { name: "Shop", primary_script: "shop-web" })).json()) as { project: { id: string } };
  world.sqlite.exec(
    `INSERT INTO project_resources (id, org_id, project_id, connection_id, kind, cloudflare_id, label, created_at) VALUES ('r1', 'org-a', '${project.id}', 'conn-a', 'd1', 'db1', 'db', '${NOW}')`,
  );
  assertEqual((await world.post(DELETE, { id: project.id }, COOKIE_B)).status, 404, "other org refused");
  assertEqual((await world.post(DELETE, { id: project.id })).status, 200, "deleted");
  assertEqual((world.sqlite.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n, 0, "project gone");
  assertEqual((world.sqlite.prepare("SELECT COUNT(*) AS n FROM project_resources").get() as { n: number }).n, 0, "resources gone");
  const rows = world.sqlite.prepare("SELECT event, project_id FROM activity ORDER BY seq").all() as { event: string; project_id: string | null }[];
  assertEqual(rows, [{ event: "ui.project.create", project_id: null }, { event: "ui.project.delete", project_id: null }], "activity kept, unlinked");
  assertEqual((await world.list()).projects.length, 0, "list empty");
});

test("a member can create and rename in the shared org but only an owner can delete", async () => {
  const world = await setup();
  const created = await world.post(CREATE, { name: "Team" }, COOKIE_MEMBER);
  assertEqual(created.status, 200, "member creates");
  const { project } = (await created.json()) as { project: { id: string } };
  assertEqual((world.sqlite.prepare("SELECT org_id FROM projects WHERE id = ?").get(project.id) as { org_id: string }).org_id, "org-a", "in the active org");
  assertEqual((await world.post(UPDATE, { id: project.id, name: "Team 2" }, COOKIE_MEMBER)).status, 200, "member renames");
  assertEqual((await world.post(DELETE, { id: project.id }, COOKIE_MEMBER)).status, 403, "member cannot delete");
  assertEqual((await world.post(DELETE, { id: project.id })).status, 200, "owner deletes");
});

test("the primary Worker cannot be changed on a project of another Cloudflare account", async () => {
  const world = await setup();
  world.sqlite.exec(
    `INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, created_at, updated_at)
     VALUES ('conn-a2', 'acct-a', 'u-acct-a', 'cfa-other', 'enc', 's', '${NOW}', '${NOW}')`,
  );
  world.sqlite.exec(
    `INSERT INTO projects (id, org_id, connection_id, name, mode, created_by_account_id, created_at, updated_at) VALUES ('p-other', 'org-a', 'conn-a2', 'Elsewhere', 'production', 'acct-a', '${NOW}', '${NOW}')`,
  );
  const response = await world.post(UPDATE, { id: "p-other", primary_script: "web" });
  assertEqual([response.status, ((await response.json()) as { error: string }).error], [409, "other_account"], "refused");
  assertEqual((await world.post(UPDATE, { id: "p-other", name: "Renamed" })).status, 200, "rename still allowed");
});

test("signed-out and unlinked sessions are refused", async () => {
  const world = await setup();
  assertEqual((await world.post(CREATE, { name: "x" }, COOKIE_UNLINKED)).status, 401, "unlinked");
  assertEqual((await world.post(CREATE, { name: "x" }, "nobody")).status, 401, "no session");
});

test("without TOKEN_ENCRYPTION_KEY (local dev) names are stored as is and still unique", async () => {
  const world = await setup(null);
  const { project } = (await (await world.post(CREATE, { name: "Plain" })).json()) as { project: { id: string } };
  assertEqual((world.sqlite.prepare("SELECT name FROM projects WHERE id = ?").get(project.id) as { name: string }).name, "Plain", "plaintext locally");
  assertEqual((await world.post(CREATE, { name: "Plain" })).status, 409, "duplicate still refused");
});

for (const [name, fn] of cases) {
  try {
    await fn();
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}
console.log(`dashboard-projects tests passed (${cases.length})`);
