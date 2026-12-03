import { handleConnect } from "./connect.ts";
import type { Env } from "./env.ts";
import { createFakeD1, type SqliteDb } from "./mcp/fake-d1.ts";
import { attachRepoWorkers, siblingProjects } from "./repo.ts";
import { sealForSession, SEAL_REFRESH_TOKEN } from "./session-crypto.ts";

function assertEqual<T>(actual: T, expected: T, message: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const github = {
  provider: "github" as const,
  namespace: "acme",
  repoName: "web",
  repoFullName: "acme/web",
  productionBranch: "main",
};

const artifacts = {
  provider: "artifacts" as const,
  namespace: "flarepunk",
  repoName: "api",
  repoFullName: "flarepunk/api",
  productionBranch: "main",
};

const merged = attachRepoWorkers(
  [github, artifacts],
  [
    { scriptName: "web-prod", repo: github },
    {
      scriptName: "marketing",
      repo: {
        provider: "github",
        namespace: "acme",
        repoName: "site",
        repoFullName: "acme/site",
        productionBranch: "main",
      },
    },
  ],
);

assertEqual(merged.find((row) => row.repoFullName === "acme/web")?.worker, "web-prod", "candidate picks Builds worker");
assertEqual(merged.find((row) => row.repoFullName === "flarepunk/api")?.worker, null, "unbound artifacts stay free");
assertEqual(merged.find((row) => row.repoFullName === "acme/site")?.worker, "marketing", "git-only repo is listed as occupied");
assertEqual(merged.length, 3, "union of candidates and bindings");

console.log("ok - repo occupancy");

// ---- 6A.2: project_repos keyed on Projects. Real SQL (node:sqlite, every cloud migration), fake Cloudflare and DO. ----

const NOW = "2026-01-01T00:00:00.000Z";
const LINK = { provider: "github", repoFullName: "acme/web", repoName: "web", namespace: "acme" };
const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => void cases.push([name, fn]);

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type World = {
  env: Env;
  sqlite: SqliteDb;
  notified: { orgId: string; seq: number }[];
  batches: string[][];
  waits: Promise<unknown>[];
  call(cookie: string, method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<{ status: number; json: any }>;
  session(cookie: string, options?: { cfConnection?: string | null; account?: string; script?: string }): Promise<void>;
};

function seedOrg(sqlite: SqliteDb, key: string, cfAccount: string): void {
  sqlite.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('acct-${key}', '${key}@x.com', '${NOW}')`);
  sqlite.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org-${key}', '${key}', '${NOW}', 'acct-${key}')`);
  sqlite.exec(`INSERT INTO memberships (org_id, account_id, role, created_at) VALUES ('org-${key}', 'acct-${key}', 'owner', '${NOW}')`);
  seedCfConnection(sqlite, `conn-${key}`, `acct-${key}`, cfAccount);
}
function seedCfConnection(sqlite: SqliteDb, id: string, owner: string, cfAccount: string): void {
  sqlite.exec(`INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, cf_account_name, refresh_token_enc, scopes, token_client, created_at, updated_at)
    VALUES ('${id}', '${owner}', 'u-${id}', '${cfAccount}', 'Acct', 'enc', 's', 'mcp', '${NOW}', '${NOW}')`);
}
function seedProject(sqlite: SqliteDb, id: string, org: string, connection: string, name: string, script: string | null): void {
  sqlite
    .prepare("INSERT INTO projects (id, org_id, connection_id, name, mode, primary_script, created_by_account_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'production', ?, ?, ?, ?)")
    .run(id, org, connection, name, script, `acct-${org.slice(4)}`, NOW, NOW);
}
const count = (sqlite: SqliteDb, sql: string, ...params: unknown[]) => Number((sqlite.prepare(sql).get(...params) as { n: number }).n);

function world(): World {
  const { db, sqlite } = createFakeD1();
  const batches: string[][] = [];
  const realBatch = db.batch.bind(db);
  (db as unknown as { batch: unknown }).batch = async (statements: { __sql: string }[]) => {
    batches.push(statements.map((statement) => statement.__sql));
    return realBatch(statements as never);
  };
  const notified: World["notified"] = [];
  const waits: Promise<unknown>[] = [];
  const env = {
    DB: db,
    OAUTH_CLIENT_ID: "dash-id",
    OAUTH_CLIENT_SECRET: "dash-secret",
    PROJECT_LIVE: {
      idFromName: (name: string) => name,
      get: (orgId: string) => ({ notify: async (input: { seq: number }) => void notified.push({ orgId, seq: input.seq }) }),
    },
  } as unknown as Env;
  seedOrg(sqlite, "a", "cfa");
  seedOrg(sqlite, "b", "cfa");
  const ctx = { waitUntil: (promise: Promise<unknown>) => void waits.push(promise) } as unknown as ExecutionContext;
  return {
    env,
    sqlite,
    notified,
    batches,
    waits,
    async session(cookie, options = {}) {
      sqlite
        .prepare("INSERT INTO connections (id, account_id, refresh_token, script_name, user_email, cf_connection_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'a@x.com', ?, ?, ?)")
        .run(await sha256Hex(cookie), options.account ?? "cfa", await sealForSession(cookie, SEAL_REFRESH_TOKEN, "rt"), options.script ?? "w", options.cfConnection === undefined ? "conn-a" : options.cfConnection, new Date().toISOString(), new Date().toISOString());
    },
    async call(cookie, method, path, body = {}) {
      const real = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://dash.cloudflare.com/oauth2/token") return Response.json({ access_token: "acc", refresh_token: "rt" });
        if (init?.method === "PUT" && url.includes("/builds/repos/connections")) return Response.json({ result: {} });
        return new Response("{}", { status: 404 });
      }) as typeof fetch;
      try {
        const url = new URL(`https://cloud.example.com/cloud/v1/connect${path}`);
        const response = await handleConnect(new Request(url, { method, headers: { cookie: `fp_connect=${cookie}` } }), url.pathname, this.env, body, ctx);
        await Promise.all(waits);
        return { status: response.status, json: await response.json() };
      } finally {
        globalThis.fetch = real;
      }
    },
  };
}

const link = (w: World, cookie = "s1", extra: Record<string, unknown> = {}) => w.call(cookie, "POST", "/repo/link", { ...LINK, ...extra });
const repoRows = (w: World, project?: string) =>
  w.sqlite.prepare(`SELECT * FROM project_repos ${project ? "WHERE project_id = ?" : ""} ORDER BY project_id`).all(...(project ? [project] : [])) as Record<string, unknown>[];

test("linking a Worker with no Project creates one Project, one link and one ui.project.create row in one batch, and pokes the DO once", async () => {
  const w = world();
  await w.session("s1");
  const res = await link(w);
  assertEqual(res.status, 200, "status");
  assertEqual(res.json.repo.scriptName, "w", "response keeps scriptName");
  assertEqual(Object.keys(res.json.repo).sort(), ["buildsConnected", "createdAt", "id", "namespace", "origin", "productionBranch", "provider", "repoFullName", "repoName", "scriptName", "updatedAt"], "RepoLink shape");
  const projects = w.sqlite.prepare("SELECT * FROM projects").all() as Record<string, unknown>[];
  assertEqual(projects.length, 1, "one project");
  assertEqual([projects[0]!.name, projects[0]!.mode, projects[0]!.primary_script, projects[0]!.connection_id, projects[0]!.created_by_account_id, projects[0]!.org_id], ["w", "production", "w", "conn-a", "acct-a", "org-a"], "project fields");
  assertEqual(repoRows(w).length, 1, "one link");
  const rows = w.sqlite.prepare("SELECT * FROM activity").all() as Record<string, unknown>[];
  assertEqual(rows.length, 1, "one activity row");
  assertEqual([rows[0]!.actor_kind, rows[0]!.actor_account_id, rows[0]!.actor_label, rows[0]!.event, rows[0]!.summary, rows[0]!.seq], ["user", "acct-a", "Dashboard", "ui.project.create", "Created project w for repo link", 1], "activity fields");
  assertEqual(JSON.parse(rows[0]!.payload as string), { changes: [{ kind: "project", op: "create", id: projects[0]!.id }] }, "changes");
  const create = w.batches.filter((batch) => batch.some((sql) => sql.includes("INSERT INTO projects")));
  assertEqual(create.length, 1, "one batch");
  assertEqual(create[0]!.map((sql) => /INTO (\w+)/.exec(sql)![1]), ["projects", "activity", "project_repos"], "project, activity and link share the batch");
  assertEqual(w.notified, [{ orgId: "org-a", seq: 1 }], "one DO poke");
});

test("linking again on the same Worker reuses the Project: no second Project, no second activity row, no second poke", async () => {
  const w = world();
  await w.session("s1");
  await link(w);
  const again = await link(w, "s1", { repoFullName: "acme/other", repoName: "other" });
  assertEqual(again.status, 200, "status");
  assertEqual(count(w.sqlite, "SELECT count(*) AS n FROM projects"), 1, "one project");
  assertEqual(count(w.sqlite, "SELECT count(*) AS n FROM activity"), 1, "one activity row");
  assertEqual(repoRows(w).length, 1, "one link");
  assertEqual(repoRows(w)[0]!.repo_full_name, "acme/other", "link updated");
  assertEqual(w.notified.length, 1, "one poke");
});

test("a name clash gives <script>-2; five clashes give 409 project_name_taken and write nothing", async () => {
  const w = world();
  await w.session("s1");
  seedProject(w.sqlite, "p0", "org-a", "conn-a", "w", "other-worker");
  const res = await link(w);
  assertEqual(res.status, 200, "status");
  assertEqual((w.sqlite.prepare("SELECT name FROM projects WHERE primary_script = 'w'").get() as { name: string }).name, "w-2", "suffixed name");
  const full = world();
  await full.session("s1");
  for (const [i, name] of ["w", "w-2", "w-3", "w-4", "w-5"].entries()) seedProject(full.sqlite, `q${i}`, "org-a", "conn-a", name, null);
  const refused = await link(full);
  assertEqual([refused.status, refused.json], [409, { error: "project_name_taken" }], "refused");
  assertEqual(count(full.sqlite, "SELECT count(*) AS n FROM projects"), 5, "no project written");
  assertEqual(count(full.sqlite, "SELECT count(*) AS n FROM activity"), 0, "no activity written");
  assertEqual(repoRows(full).length, 0, "no link written");
  assertEqual(full.notified.length, 0, "no poke");
});

test("two sibling Projects: link writes identical rows in one batch, reads agree, builds flag updates both, unlink removes both", async () => {
  const w = world();
  await w.session("s1");
  seedProject(w.sqlite, "p1", "org-a", "conn-a", "one", "w");
  seedProject(w.sqlite, "p2", "org-a", "conn-a", "two", "w");
  seedProject(w.sqlite, "px", "org-a", "conn-a", "elsewhere", "other");
  assertEqual(await siblingProjects(w.env.DB, w.env.TOKEN_ENCRYPTION_KEY, "org-a", "cfa", "w"), ["p1", "p2"], "siblings");
  const res = await link(w);
  assertEqual(res.status, 200, "link status");
  const rows = repoRows(w);
  assertEqual(rows.map((row) => row.project_id), ["p1", "p2"], "a row per sibling, none on the other Worker");
  const strip = (row: Record<string, unknown>) => ({ ...row, id: 0, project_id: 0 });
  assertEqual(strip(rows[0]!), strip(rows[1]!), "identical rows");
  assertEqual(w.batches.filter((batch) => batch.filter((sql) => sql.includes("INTO project_repos")).length === 2).length, 1, "both rows in one batch");
  assertEqual(count(w.sqlite, "SELECT count(*) AS n FROM activity"), 0, "no project created, no activity");

  const read = await w.call("s1", "GET", "/repo");
  assertEqual(read.json.repo.repoFullName, "acme/web", "read finds the link");
  w.sqlite.exec("UPDATE project_repos SET repo_full_name = 'acme/newer', updated_at = '2999-01-01T00:00:00.000Z' WHERE project_id = 'p2'");
  assertEqual((await w.call("s1", "GET", "/repo")).json.repo.repoFullName, "acme/newer", "newest updated_at wins on drift");
  w.sqlite.exec("UPDATE project_repos SET repo_full_name = 'acme/web', updated_at = '2026-01-01T00:00:00.000Z'");

  const builds = await w.call("s1", "POST", "/repo/builds");
  assertEqual(builds.status, 200, "builds status");
  assertEqual(repoRows(w).map((row) => row.builds_connected), [1, 1], "builds flag on both");

  const unlinked = await w.call("s1", "POST", "/repo/unlink");
  assertEqual(unlinked.json, { repo: null }, "unlink response");
  assertEqual(repoRows(w).length, 0, "both rows gone");
  assertEqual(count(w.sqlite, "SELECT count(*) AS n FROM projects"), 3, "Projects stay");
});

test("dashboard auto-create gets only its own link; a link on another Worker is untouched", async () => {
  const w = world();
  await w.session("s1");
  seedProject(w.sqlite, "px", "org-a", "conn-a", "elsewhere", "other");
  w.sqlite
    .prepare("INSERT INTO project_repos (id, org_id, project_id, provider, namespace, repo_name, repo_full_name, production_branch, builds_connected, created_at, updated_at) VALUES ('lx', 'org-a', 'px', 'github', 'z', 'z', 'z/z', 'main', 0, ?, ?)")
    .run(NOW, NOW);
  await link(w);
  assertEqual(repoRows(w).length, 2, "two rows");
  const created = w.sqlite.prepare("SELECT id FROM projects WHERE primary_script = 'w'").get() as { id: string };
  assertEqual(repoRows(w, created.id)[0]!.repo_full_name, "acme/web", "new Project holds its own link");
  assertEqual(repoRows(w, "px")[0]!.repo_full_name, "z/z", "other Worker's link untouched");
});

test("reads on a Worker with no Project report no link and create nothing", async () => {
  const w = world();
  await w.session("s1");
  const read = await w.call("s1", "GET", "/repo");
  assertEqual(read.json.repo, null, "no link");
  for (const path of ["/repo/branches", "/repo/readme"]) assertEqual((await w.call("s1", "GET", path)).status, 404, `${path} not found`);
  assertEqual((await w.call("s1", "POST", "/repo/builds")).status, 404, "builds not found");
  assertEqual(count(w.sqlite, "SELECT count(*) AS n FROM projects"), 0, "no Project");
  assertEqual(count(w.sqlite, "SELECT count(*) AS n FROM activity"), 0, "no activity");
});

test("a link survives deleting the session row and signing in again; a second session of the user sees it", async () => {
  const w = world();
  await w.session("s1");
  await link(w);
  await w.session("s2");
  assertEqual((await w.call("s2", "GET", "/repo")).json.repo.repoFullName, "acme/web", "second session sees the link");
  w.sqlite.exec("PRAGMA foreign_keys = ON");
  w.sqlite.prepare("DELETE FROM connections WHERE id = ?").run(await sha256Hex("s1"));
  w.sqlite.prepare("DELETE FROM connections WHERE id = ?").run(await sha256Hex("s2"));
  assertEqual(repoRows(w).length, 1, "link survives session deletion");
  await w.session("s3");
  assertEqual((await w.call("s3", "GET", "/repo")).json.repo.repoFullName, "acme/web", "new session, same Connection");
});

test("after a re-point the link is still found", async () => {
  const w = world();
  await w.session("s1");
  await link(w);
  seedCfConnection(w.sqlite, "conn-a2", "acct-a", "cfa");
  w.sqlite.exec("UPDATE projects SET connection_id = 'conn-a2'");
  assertEqual((await w.call("s1", "GET", "/repo")).json.repo.repoFullName, "acme/web", "same account, still a sibling");
});

test("another org with the same script does not see the link", async () => {
  const w = world();
  await w.session("s1");
  await w.session("sb", { cfConnection: "conn-b" });
  await link(w);
  assertEqual((await w.call("sb", "GET", "/repo")).json.repo, null, "org b sees no link");
  assertEqual(count(w.sqlite, "SELECT count(*) AS n FROM projects WHERE org_id = 'org-b'"), 0, "org b has no Project");
});

test("unlink deletes the link and keeps the Project; deleting a Project deletes its link", async () => {
  const w = world();
  await w.session("s1");
  await link(w);
  await w.call("s1", "POST", "/repo/unlink");
  assertEqual(repoRows(w).length, 0, "link gone");
  assertEqual(count(w.sqlite, "SELECT count(*) AS n FROM projects"), 1, "Project kept");
  await link(w);
  assertEqual(repoRows(w).length, 1, "relinked on the same Project");
  assertEqual(count(w.sqlite, "SELECT count(*) AS n FROM projects"), 1, "still one Project");
  w.sqlite.exec("DELETE FROM activity");
  w.sqlite.exec("DELETE FROM projects");
  assertEqual(repoRows(w).length, 0, "cascade removed the link");
});

test("an unlinked session or revoked Connection gets 401 reconnect_required; an account mismatch gets 409", async () => {
  const w = world();
  await w.session("unlinked", { cfConnection: null });
  await w.session("revoked");
  w.sqlite.exec(`UPDATE cf_connections SET revoked_at = '${NOW}' WHERE id = 'conn-a'`);
  await w.session("other-account", { cfConnection: "conn-b", account: "cfa-different" });
  for (const cookie of ["unlinked", "revoked"]) {
    const res = await w.call(cookie, "GET", "/repo");
    assertEqual([res.status, res.json], [401, { error: "reconnect_required" }], cookie);
  }
  const mismatch = await w.call("other-account", "POST", "/repo/link", LINK);
  assertEqual([mismatch.status, mismatch.json], [409, { error: "reconnect_required" }], "account mismatch");
  assertEqual(count(w.sqlite, "SELECT count(*) AS n FROM projects"), 0, "nothing written");
});

test("confirm: with foreign keys on, deleting a session row cascades the OLD (pre-0020) project_repos rows", async () => {
  const nodeSqlite = "node:sqlite";
  const nodeFs = "node:fs";
  const { DatabaseSync } = (await import(nodeSqlite)) as { DatabaseSync: new (path: string) => SqliteDb };
  const fs = (await import(nodeFs)) as { readdirSync(p: string): string[]; readFileSync(p: string, enc: string): string };
  const dir = new URL("../../../packages/core/migrations/cloud/", (import.meta as unknown as { url: string }).url).pathname;
  const old = new DatabaseSync(":memory:");
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".sql") && name < "0020").sort()) old.exec(fs.readFileSync(dir + file, "utf8"));
  old.exec(`INSERT INTO connections (id, created_at, updated_at) VALUES ('sess', '${NOW}', '${NOW}')`);
  old.exec(`INSERT INTO project_repos (id, connection_id, script_name, provider, repo_name, repo_full_name, created_at, updated_at) VALUES ('r', 'sess', 'w', 'github', 'web', 'acme/web', '${NOW}', '${NOW}')`);
  old.exec("DELETE FROM connections WHERE id = 'sess'");
  assertEqual(count(old, "SELECT count(*) AS n FROM project_repos"), 0, "old link cascaded away with the session");
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.log("repo tests passed");
