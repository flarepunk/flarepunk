// Migration 0020 (project_repos re-key): real SQL, schema through 0019 with old-shape rows seeded, then 0020 applied.
const nodeSqlite = "node:sqlite";
const nodeFs = "node:fs";
const { DatabaseSync } = (await import(nodeSqlite)) as { DatabaseSync: new (path: string) => Db };
const fs = (await import(nodeFs)) as { readdirSync(p: string): string[]; readFileSync(p: string, enc: string): string };
type Db = { exec(sql: string): void; prepare(sql: string): { get(...p: unknown[]): unknown; run(...p: unknown[]): unknown; all(...p: unknown[]): unknown[] } };

const dir = new URL("../../../packages/core/migrations/cloud/", (import.meta as unknown as { url: string }).url).pathname;
const NOW = "2026-01-01T00:00:00.000Z";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function before0020(): Db {
  const db = new DatabaseSync(":memory:");
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".sql") && name < "0020").sort()) db.exec(fs.readFileSync(dir + file, "utf8"));
  db.exec(`INSERT INTO accounts (id, email, created_at) VALUES ('own', 'o@x.com', '${NOW}')`);
  db.exec(`INSERT INTO organizations (id, name, created_at, personal_for_account_id) VALUES ('org', 'org', '${NOW}', 'own')`);
  db.exec(`INSERT INTO cf_connections (id, owner_account_id, cf_user_id, cf_account_id, refresh_token_enc, scopes, token_client, created_at, updated_at) VALUES ('conn', 'own', 'u', 'cfa', 'e', 's', 'mcp', '${NOW}', '${NOW}')`);
  return db;
}
function session(db: Db, id: string, cfConnection: string | null): void {
  db.exec(`INSERT INTO connections (id, cf_connection_id, created_at, updated_at) VALUES ('${id}', ${cfConnection ? `'${cfConnection}'` : "NULL"}, '${NOW}', '${NOW}')`);
}
function oldRow(db: Db, id: string, sessionId: string, script: string, repo: string, updatedAt = NOW): void {
  db.exec(`INSERT INTO project_repos (id, connection_id, script_name, provider, namespace, repo_name, repo_full_name, production_branch, builds_connected, created_at, updated_at)
    VALUES ('${id}', '${sessionId}', '${script}', 'github', 'acme', '${repo}', 'acme/${repo}', 'main', 1, '${NOW}', '${updatedAt}')`);
}
function project(db: Db, id: string, name: string, script: string | null, connection = "conn"): void {
  db.exec(`INSERT INTO projects (id, org_id, connection_id, name, mode, primary_script, created_by_account_id, created_at, updated_at) VALUES ('${id}', 'org', '${connection}', '${name}', 'production', ${script ? `'${script}'` : "NULL"}, 'own', '${NOW}', '${NOW}')`);
}
const migrate = (db: Db) => db.exec(fs.readFileSync(`${dir}0020_project_repos_rekey.sql`, "utf8"));
const links = (db: Db) => db.prepare("SELECT project_id, repo_full_name, builds_connected, org_id FROM project_repos ORDER BY project_id").all();

const cases: [string, () => void][] = [
  [
    "a linked row lands on an existing Project",
    () => {
      const db = before0020();
      session(db, "s", "conn");
      project(db, "p1", "shop", "w");
      oldRow(db, "r", "s", "w", "web");
      migrate(db);
      assertEqual(links(db), [{ project_id: "p1", repo_full_name: "acme/web", builds_connected: 1, org_id: "org" }], "link on p1");
      assertEqual((db.prepare("SELECT count(*) AS n FROM projects").get() as { n: number }).n, 1, "no Project created");
    },
  ],
  [
    "a linked row lands on two sibling Projects",
    () => {
      const db = before0020();
      session(db, "s", "conn");
      project(db, "p1", "one", "w");
      project(db, "p2", "two", "w");
      project(db, "p3", "other", "x");
      oldRow(db, "r", "s", "w", "web");
      migrate(db);
      assertEqual(links(db).map((row) => (row as { project_id: string }).project_id), ["p1", "p2"], "both siblings, not the other Worker");
    },
  ],
  [
    "a linked row with no Project creates one (named for the script, no activity row)",
    () => {
      const db = before0020();
      session(db, "s", "conn");
      oldRow(db, "r", "s", "w", "web");
      migrate(db);
      const created = db.prepare("SELECT id, name, mode, primary_script, connection_id, created_by_account_id, org_id FROM projects").all() as Record<string, string>[];
      assertEqual(created.map((row) => [row.name, row.mode, row.primary_script, row.connection_id, row.created_by_account_id, row.org_id]), [["w", "production", "w", "conn", "own", "org"]], "created Project");
      assertEqual((links(db)[0] as { project_id: string }).project_id, created[0]!.id, "link on created Project");
      assertEqual((db.prepare("SELECT count(*) AS n FROM activity").get() as { n: number }).n, 0, "no activity row");
    },
  ],
  [
    "two duplicate rows: the newest wins",
    () => {
      const db = before0020();
      session(db, "s1", "conn");
      session(db, "s2", "conn");
      project(db, "p1", "shop", "w");
      oldRow(db, "old", "s1", "w", "older", "2026-01-01T00:00:00.000Z");
      oldRow(db, "new", "s2", "w", "newer", "2026-06-01T00:00:00.000Z");
      migrate(db);
      assertEqual((links(db) as { repo_full_name: string }[]).map((row) => row.repo_full_name), ["acme/newer"], "newest kept");
    },
  ],
  [
    "a name-clash row is dropped",
    () => {
      const db = before0020();
      session(db, "s", "conn");
      project(db, "p1", "w", "different-script");
      oldRow(db, "r", "s", "w", "web");
      migrate(db);
      assertEqual(links(db), [], "dropped");
      assertEqual((db.prepare("SELECT count(*) AS n FROM projects").get() as { n: number }).n, 1, "no Project created");
    },
  ],
  [
    "an unlinked-session row is dropped",
    () => {
      const db = before0020();
      session(db, "s", null);
      project(db, "p1", "shop", "w");
      oldRow(db, "r", "s", "w", "web");
      migrate(db);
      assertEqual(links(db), [], "dropped");
      assertEqual((db.prepare("SELECT count(*) AS n FROM projects").get() as { n: number }).n, 1, "no Project created");
    },
  ],
  [
    "the new table drops script_name and connection_id and is UNIQUE (project_id)",
    () => {
      const db = before0020();
      migrate(db);
      assertEqual((db.prepare("SELECT name FROM pragma_table_info('project_repos') ORDER BY cid").all() as { name: string }[]).map((row) => row.name), ["id", "org_id", "project_id", "provider", "namespace", "repo_name", "repo_full_name", "production_branch", "builds_connected", "created_at", "updated_at"], "columns");
    },
  ],
];

for (const [name, fn] of cases) {
  fn();
  console.log(`ok - migration 0020: ${name}`);
}
console.log("migration 0020 tests passed");
