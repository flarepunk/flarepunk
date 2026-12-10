import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../crypto.ts";
import type { Env } from "../env.ts";
import worker from "../index.ts";
import { BOOKMARK_KEY, FAILED_KEY, ensureMigrated, schemaVersion, statements } from "../migrations.ts";
import { MIGRATIONS } from "../migrations-data.ts";
import { createEmptyD1, createFakeKv, createRuntimeD1, migrationFiles, migrationSql, shareD1 } from "./fake-d1.ts";

const ORIGIN = "https://app.example.com";
const RUNTIME_URL = "https://flarepunk-runtime.example.workers.dev";
const NOW = new Date("2026-02-01T10:00:00.000Z");

/** A database with the runtime's schema applied but no ledger rows: the state a replayed baseline has to refuse. */
function withSchema(sqlite: ReturnType<typeof createEmptyD1>["sqlite"]): void {
  sqlite.exec(migrationSql("0001_init.sql"));
  sqlite.exec(
    "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)",
  );
}

/** The migrator's own ledger and `settings` table, so a lease can be written before any migration runs. */
function withSettings(sqlite: ReturnType<typeof createEmptyD1>["sqlite"]): void {
  sqlite.exec(
    "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)",
  );
  sqlite.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
}

function record(
  sqlite: ReturnType<typeof createEmptyD1>["sqlite"],
  version: number,
  checksum = MIGRATIONS.find((migration) => migration.version === version)!.checksum,
): void {
  sqlite
    .prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
    .run(version, `${String(version).padStart(4, "0")}_seed.sql`, checksum, NOW.toISOString());
}

function setting(sqlite: ReturnType<typeof createEmptyD1>["sqlite"], key: string): unknown {
  const row = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? JSON.parse(row.value) : null;
}

function versions(sqlite: ReturnType<typeof createEmptyD1>["sqlite"]): number[] {
  return sqlite
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((row) => Number((row as { version: number }).version));
}

test("embedded migrations match the files on disk byte for byte", async () => {
  const files = migrationFiles();
  assert.equal(MIGRATIONS.length, files.length);
  for (const [index, file] of files.entries()) {
    const entry = MIGRATIONS[index]!;
    assert.equal(entry.name, file);
    assert.equal(entry.version, Number(file.slice(0, 4)));
    assert.equal(entry.sql, migrationSql(file), `${file}: embedded SQL is stale, regenerate migrations-data.ts`);
    assert.equal(entry.checksum, await sha256(migrationSql(file)), `${file}: checksum is stale`);
  }
});

test("applies every pending migration once and records the ledger", async () => {
  const { db, sqlite } = createEmptyD1();
  const state = await ensureMigrated({ DB: db } as Env);
  assert.equal(state.ok, true);
  assert.equal(state.code, null);
  assert.equal(state.applied, MIGRATIONS.length);
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => String((row as { name: string }).name));
  for (const table of [
    "schema_migrations",
    "projects",
    "project_resources",
    "project_previews",
    "project_repos",
    "activity",
    "members",
    "settings",
    "grant",
    "oauth_clients",
    "oauth_codes",
    "access_tokens",
    "refresh_tokens",
    "rate_limits",
    // 0002: the remembered-device public keys (apps/runtime/src/device.ts).
    "device_keys",
  ]) {
    assert.ok(tables.includes(table), `${table} exists`);
  }
  // The two tables the greenfield baseline does not create: no Workers AI consent and no second feed.
  assert.ok(!tables.includes("ai_consents"), "no ai_consents");
  assert.ok(!tables.includes("feed_events"), "no feed_events");
  assert.deepEqual(versions(sqlite), MIGRATIONS.map((migration) => migration.version));

  // A second isolate (a new D1 handle on the same database) finds nothing to do.
  const second = await ensureMigrated({ DB: shareD1(sqlite).db } as Env);
  assert.equal(second.ok, true);
  assert.equal(second.applied, 0);
  assert.equal(second.schema, MIGRATIONS.at(-1)!.version);
});

test("schemaVersion reports the applied version and 0 before the ledger exists", async () => {
  const { db } = createEmptyD1();
  assert.equal(await schemaVersion(db), 0);
  await ensureMigrated({ DB: db } as Env);
  assert.equal(await schemaVersion(db), MIGRATIONS.at(-1)!.version);
});

test("two migrators on one database apply each migration exactly once", async () => {
  const { db, sqlite } = createEmptyD1();
  const second = shareD1(sqlite);
  const [first, other] = await Promise.all([
    ensureMigrated({ DB: db } as Env),
    ensureMigrated({ DB: second.db } as Env),
  ]);
  assert.ok(first.ok && other.ok, "neither migrator failed the series");
  assert.deepEqual(versions(sqlite), MIGRATIONS.map((migration) => migration.version), "one ledger row per migration");
  assert.equal(first.applied + other.applied >= MIGRATIONS.length, true);
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'rate_limits'").get()!.count,
    1,
    "the whole series applied",
  );
});

test("a live lease makes another migrator wait", async () => {
  // `settings` exists and a live lease is on it, so this migrator has a row to write and must step aside.
  const live = createEmptyD1();
  withSettings(live.sqlite);
  live.sqlite
    .prepare("INSERT INTO settings (key, value) VALUES ('migration_lock', ?)")
    .run(JSON.stringify({ owner: "another-migrator", expires: Date.now() + 60_000 }));
  const waiting = await ensureMigrated({ DB: live.db } as Env);
  assert.equal(waiting.busy, true, "nothing to do while another migrator holds the lease");
  assert.equal(waiting.applied, 0);
  assert.deepEqual(versions(live.sqlite), [], "no migration ran behind the live lease");
  assert.equal(
    live.sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'projects'").get()!.count,
    0,
  );
});

test("a checksum mismatch stops the series, records the code and refuses writes", async () => {
  const { db, sqlite } = createEmptyD1();
  withSchema(sqlite);
  record(sqlite, 1, "0".repeat(64));
  const env = { DB: db, CACHE: createFakeKv().kv, DASHBOARD_ORIGINS: ORIGIN } as Env;

  const state = await ensureMigrated(env);
  assert.equal(state.ok, false);
  assert.equal(state.code, "migration_failed");
  const failed = setting(sqlite, FAILED_KEY) as { version: number; code: string; at: string };
  assert.equal(failed.version, 1);
  assert.equal(failed.code, "checksum_mismatch");
  assert.ok(Date.parse(failed.at) > 0);
  assert.deepEqual(versions(sqlite), [1], "nothing was applied on top of the drifted schema");

  const write = await worker.fetch(
    new Request(`${RUNTIME_URL}/connect/kv/update`, { method: "POST", body: "{}" }),
    env,
  );
  assert.equal(write.status, 409);
  assert.deepEqual(await write.json(), { error: "migration_failed" });
  // Reads keep working, so the dashboard can explain what happened.
  assert.equal((await worker.fetch(new Request(`${RUNTIME_URL}/health`), env)).status, 200);
});

test("an expired lease is taken over, and a failing migration releases it and records migration_failed", async () => {
  // A `settings` table with an expired lease on it, and no ledger rows: this migrator takes the lease over and then
  // fails on the `settings` table the baseline tries to create. Nothing is applied, the failure is recorded, and the
  // lease is handed back.
  const { db, sqlite } = createEmptyD1();
  withSettings(sqlite);
  sqlite
    .prepare("INSERT INTO settings (key, value) VALUES ('migration_lock', ?)")
    .run(JSON.stringify({ owner: "gone", expires: Date.now() - 60_000 }));
  const state = await ensureMigrated({ DB: db } as Env);
  assert.equal(state.ok, false);
  assert.equal(state.code, "migration_failed");
  const failed = setting(sqlite, FAILED_KEY) as { version: number; code: string };
  assert.equal(failed.code, "migration_failed");
  assert.equal(failed.version, 1, "the failing version is recorded");
  assert.equal((setting(sqlite, "migration_lock") as { owner: string }).owner, "", "the lease is released");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'projects'").get()!.count,
    0,
    "the failed batch rolled back",
  );
});

test("a database ahead of this code refuses writes and keeps reads", async () => {
  const { db, sqlite } = createRuntimeD1();
  sqlite
    .prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (99, '0099_future.sql', ?, ?)")
    .run("f".repeat(64), NOW.toISOString());
  const bearer = "bearer-token-value";
  sqlite.prepare("INSERT INTO members (subject, role, created_at) VALUES ('cf:user-1', 'owner', ?)").run(NOW.toISOString());
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, subject, expires_at, created_at) VALUES (?, 'cf:user-1', ?, ?)")
    .run(await sha256(bearer), new Date(Date.now() + 3_600_000).toISOString(), NOW.toISOString());
  const env = { DB: db, CACHE: createFakeKv().kv, DASHBOARD_ORIGINS: ORIGIN, RUNTIME_VERSION: "1.2.3" } as Env;

  const write = await worker.fetch(
    new Request(`${RUNTIME_URL}/connect/kv/update`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: "{}",
    }),
    env,
  );
  assert.equal(write.status, 409);
  assert.deepEqual(await write.json(), { error: "schema_ahead" });

  const read = await worker.fetch(
    new Request(`${RUNTIME_URL}/connect/status`, { headers: { authorization: `Bearer ${bearer}` } }),
    env,
  );
  assert.equal(read.status, 200, "reads keep working");
  const health = (await (await worker.fetch(new Request(`${RUNTIME_URL}/health`), env)).json()) as { schema: number };
  assert.equal(health.schema, 99, "health reports the schema the database really has");
});

test("the migrator takes a Time Travel bookmark before applying anything, and /health returns it", async () => {
  // A database that predates the ledger: `settings` and `grant` are already there, so this migrator has a token to
  // quote and a restore point to take. Greenfield means that database cannot be brought forward (recreate it), which is
  // exactly why the bookmark is written first: the failure is recorded with a restore point already in hand.
  const { db, sqlite } = createEmptyD1();
  withSettings(sqlite);
  sqlite.exec(
    "CREATE TABLE grant (id INTEGER PRIMARY KEY CHECK (id = 1), cf_user_id TEXT NOT NULL, account_id TEXT NOT NULL, scopes TEXT NOT NULL, refresh_token_enc TEXT NOT NULL, access_token_enc TEXT, access_expires_at TEXT, updated_at TEXT NOT NULL)",
  );
  sqlite
    .prepare("INSERT INTO grant (id, cf_user_id, account_id, scopes, refresh_token_enc, access_token_enc, access_expires_at, updated_at) VALUES (1, 'user-1', 'account-1', 'd1.read', 'refresh-1', 'access-1', ?, ?)")
    .run(new Date(Date.now() + 3_600_000).toISOString(), NOW.toISOString());
  const env = {
    DB: db,
    CACHE: createFakeKv().kv,
    CF_ACCOUNT_ID: "account-1",
    D1_DATABASE_ID: "database-1",
    RUNTIME_VERSION: "1.2.3",
    DASHBOARD_ORIGINS: ORIGIN,
  } as Env;

  const real = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/accounts/account-1/d1/database/database-1/time_travel/bookmark")) {
      return Response.json({ result: { bookmark: "000004e5-0000-0000-0000-000000000000" } });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  try {
    const state = await ensureMigrated(env);
    assert.equal(state.code, "migration_failed", "the baseline cannot be replayed onto tables that already exist");
    assert.equal(calls.length, 1, "one bookmark call before applying anything");
    const bookmark = setting(sqlite, BOOKMARK_KEY) as { bookmark: string; at: string; fromSchema: number };
    assert.equal(bookmark.bookmark, "000004e5-0000-0000-0000-000000000000");
    assert.equal(bookmark.fromSchema, 0, "the schema this migration started from");
    assert.ok(Date.parse(bookmark.at) > 0);

    const health = (await (await worker.fetch(new Request(`${RUNTIME_URL}/health`), env)).json()) as {
      bookmark: { bookmark: string; fromSchema: number };
    };
    assert.equal(health.bookmark.bookmark, bookmark.bookmark);
    assert.equal(health.bookmark.fromSchema, 0);
  } finally {
    globalThis.fetch = real;
  }
});

test("a bookmark that cannot be taken does not block the migration", async () => {
  const { db, sqlite } = createEmptyD1();
  const env = { DB: db, CACHE: createFakeKv().kv, CF_ACCOUNT_ID: "account-1", D1_DATABASE_ID: "database-1" } as Env;
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response("nope", { status: 500 })) as typeof fetch;
  try {
    const state = await ensureMigrated(env);
    assert.equal(state.ok, true, "self-hosted installs may not be able to take a bookmark");
    assert.equal(state.applied, MIGRATIONS.length);
    assert.equal(setting(sqlite, BOOKMARK_KEY), null);
  } finally {
    globalThis.fetch = real;
  }
});

test("statement splitting ignores comments and semicolons inside strings", () => {
  const sql = "-- header; not a statement\nCREATE TABLE a (x TEXT);\nCREATE TABLE b (y TEXT DEFAULT ';');\n";
  const parts = statements(sql);
  assert.equal(parts.length, 2);
  assert.match(parts[0]!, /CREATE TABLE a/);
  assert.match(parts[1]!, /DEFAULT ';'/);
});
