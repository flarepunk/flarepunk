// The runtime owns its schema. Every isolate migrates lazily before its first request (and on the daily cron), under a
// D1 lease, with one ledger and a checksum stop.
//
// Why a lease: an automatic on-load migration means two concurrent requests (a dashboard poll plus an MCP call) can race,
// and a double-applied `ALTER TABLE` corrupts the user's only copy. The lease is a conditional upsert on
// `settings.migration_lock`, held only when D1 reports exactly one changed row, and ownership is re-checked before every
// migration in the series.
//
// The ledger is `schema_migrations`, created here rather than by a migration file. It is the only ledger: the runtime is
// greenfield, so no database has ever been migrated by Wrangler's `d1_migrations` and there is nothing to adopt from it.
import { randomToken } from "./crypto.ts";
import type { Env } from "./env.ts";
import { cloudflareAccessToken } from "./grant.ts";
import { MIGRATIONS, type Migration } from "./migrations-data.ts";

/** `{ version, code, at }`: a migration that failed, which refuses writes until someone fixes it. */
export const FAILED_KEY = "migration_failed";
/** `{ bookmark, at, fromSchema }`: the D1 Time Travel point taken before the last upgrade. */
export const BOOKMARK_KEY = "last_premigration_bookmark";
/** Held for five minutes: longer than any single statement or batch this migrator issues. */
export const LEASE_MS = 5 * 60 * 1000;

const LEASE_KEY = "migration_lock";
const API = "https://api.cloudflare.com/client/v4";
const LEDGER = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
)`;
const HIGHEST = Math.max(...MIGRATIONS.map((migration) => migration.version));

export type MigrateOptions = { fetchImpl?: typeof fetch; now?: () => number };

/**
 * What the request path needs to know. `code` is the 409 a write gets; `busy` means another migrator owns the series
 * right now, which is not memoized so the next request asks again.
 */
export type MigrateState = {
  ok: boolean;
  code: "migration_failed" | "schema_ahead" | null;
  schema: number;
  applied: number;
  busy?: boolean;
};

// Memoized per isolate and per D1 binding: one run per isolate, and a test that hands in a fresh database gets a fresh
// run. Keyed by the binding rather than by a module flag so a second database in the same process is not skipped.
const runs = new WeakMap<D1Database, Promise<MigrateState>>();

/**
 * Applies every pending bundled migration once, at most one series at a time, and reports whether writes may proceed.
 * A failed or ahead schema keeps reads working and refuses writes (see `code`).
 */
export async function ensureMigrated(env: Env, options: MigrateOptions = {}): Promise<MigrateState> {
  const running = runs.get(env.DB);
  if (running) return running;
  const run = migrate(env, options).catch(
    (): MigrateState => ({ ok: false, code: "migration_failed", schema: 0, applied: 0 }),
  );
  runs.set(env.DB, run);
  const state = await run;
  // Another migrator holds the lease: drop the memo so the next request re-reads the schema instead of trusting a run
  // that did nothing.
  if (state.busy) runs.delete(env.DB);
  return state;
}

async function migrate(env: Env, options: MigrateOptions): Promise<MigrateState> {
  const db = env.DB;
  try {
    await db.prepare(LEDGER).run();
    const ledger = await ledgerChecksums(db);
    const drifted = driftedVersion(ledger);
    if (drifted !== null) {
      // The embedded SQL for a version that is already applied changed: applying anything else on top of it would build
      // on a schema nobody can reason about, so stop and ask for support instead.
      await recordFailure(env, drifted, "checksum_mismatch", options);
      return { ok: false, code: "migration_failed", schema: highestOf(ledger), applied: 0 };
    }
    const applied = highestOf(ledger);
    if (applied > HIGHEST) {
      // This code is older than the database. Never downgrade: reads keep working, writes stop.
      return { ok: false, code: "schema_ahead", schema: applied, applied: 0 };
    }
    const pending = MIGRATIONS.filter((migration) => !ledger.has(migration.version));
    if (pending.length === 0) return { ok: true, code: null, schema: applied, applied: 0 };

    await bookmark(env, options, applied);

    const owner = randomToken();
    let lease = await acquire(env, owner, options);
    if (lease === "busy") return { ok: true, code: null, schema: applied, applied: 0, busy: true };
    let done = 0;
    let current: Migration | null = null;
    try {
      for (const migration of pending) {
        current = migration;
        if (lease === "unavailable") {
          // A database with no `settings` table has never been installed: 0001 creates it, so there is no lease to take
          // yet. From the next migration on, the lease guards the series.
          lease = await acquire(env, owner, options);
          if (lease === "busy") {
            return { ok: true, code: null, schema: await schemaVersion(db), applied: done, busy: true };
          }
        } else if (!(await ownsLease(env, owner))) {
          return { ok: true, code: null, schema: await schemaVersion(db), applied: done, busy: true };
        }
        await applyOne(db, migration);
        done += 1;
      }
    } catch (error) {
      const errorCode = error instanceof Error ? error.message : "migration_failed";
      console.error("migration_failed", current?.version ?? 0, errorCode);
      await releaseLease(env, owner);
      await recordFailure(env, current?.version ?? 0, "migration_failed", options);
      return { ok: false, code: "migration_failed", schema: await schemaVersion(db), applied: done };
    }
    await releaseLease(env, owner);
    return { ok: true, code: null, schema: HIGHEST, applied: done };
  } catch (error) {
    // Nothing this migrator owns could be read or written (a D1 outage, a locked database): refuse writes rather than
    // let them run against a schema in an unknown state.
    console.error("migration_run_failed", error instanceof Error ? error.message : "error");
    return { ok: false, code: "migration_failed", schema: 0, applied: 0 };
  }
}

/**
 * One migration in a single batch together with its ledger row, so it applies exactly once or not at all. Two migrators
 * can still meet on a database that has no `settings` table yet (a fresh one) where there is no lease to take: whoever
 * loses that race finds the row in the ledger and steps aside instead of failing the series.
 */
async function applyOne(db: D1Database, migration: Migration): Promise<void> {
  const ledger = db
    .prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
    .bind(migration.version, migration.name, migration.checksum, new Date().toISOString());
  try {
    await db.batch([...statements(migration.sql).map((sql) => db.prepare(sql)), ledger]);
  } catch (error) {
    const row = await db
      .prepare("SELECT version FROM schema_migrations WHERE version = ?")
      .bind(migration.version)
      .first<{ version: number }>();
    if (row) return;
    throw error;
  }
}

/** The plan's conditional upsert, verbatim: the row is taken only when its lease has expired (or it does not exist). */
async function acquire(env: Env, owner: string, options: MigrateOptions): Promise<"held" | "busy" | "unavailable"> {
  if (!(await hasSettings(env.DB))) return "unavailable";
  const now = (options.now ?? Date.now)();
  const result = await env.DB.prepare(
    "INSERT INTO settings(key, value) VALUES('migration_lock', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE json_extract(settings.value, '$.expires') < ?",
  )
    .bind(JSON.stringify({ owner, expires: now + LEASE_MS }), now)
    .run();
  return Number(result.meta?.changes ?? 0) === 1 ? "held" : "busy";
}

async function ownsLease(env: Env, owner: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(LEASE_KEY).first<{ value: string }>();
  if (!row) return false;
  try {
    return (JSON.parse(row.value) as { owner?: string }).owner === owner;
  } catch {
    return false;
  }
}

/**
 * Releases only this migrator's own lease, so an expired one another migrator has taken over is left alone. A release
 * that cannot be written is logged and dropped: the series already finished, and the lease expires on its own.
 */
async function releaseLease(env: Env, owner: string): Promise<void> {
  try {
    await env.DB.prepare("UPDATE settings SET value = ? WHERE key = ? AND json_extract(value, '$.owner') = ?")
      .bind(JSON.stringify({ owner: "", expires: 0 }), LEASE_KEY, owner)
      .run();
  } catch {
    console.error("migration_lease_release_failed");
  }
}

async function hasSettings(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'")
    .first<{ name: string }>();
  return Boolean(row);
}

/**
 * A D1 Time Travel bookmark, taken before anything is applied so the user has a restore point to quote to support.
 * Non-blocking by contract: a self-hosted install may have no grant, no account id or no scope for it, and none of
 * those should stop a migration. Logged as codes only.
 */
async function bookmark(env: Env, options: MigrateOptions, fromSchema: number): Promise<void> {
  const accountId = env.CF_ACCOUNT_ID;
  const databaseId = env.D1_DATABASE_ID;
  if (!accountId || !databaseId) return;
  try {
    const token = await cloudflareAccessToken(env);
    const response = await (options.fetchImpl ?? fetch)(
      `${API}/accounts/${accountId}/d1/database/${databaseId}/time_travel/bookmark`,
      { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) },
    );
    const body = (await response.json().catch(() => null)) as { result?: { bookmark?: unknown } } | null;
    const value = typeof body?.result?.bookmark === "string" ? body.result.bookmark : "";
    if (!response.ok || !value) {
      console.error("migration_bookmark_unavailable", response.status);
      return;
    }
    await putSetting(
      env.DB,
      BOOKMARK_KEY,
      JSON.stringify({ bookmark: value, at: new Date((options.now ?? Date.now)()).toISOString(), fromSchema }),
    );
  } catch (error) {
    console.error("migration_bookmark_failed", error instanceof Error ? error.message : "error");
  }
}

async function recordFailure(env: Env, version: number, errorCode: string, options: MigrateOptions): Promise<void> {
  try {
    await putSetting(
      env.DB,
      FAILED_KEY,
      JSON.stringify({ version, code: errorCode, at: new Date((options.now ?? Date.now)()).toISOString() }),
    );
  } catch {
    // The database itself is the thing that failed (0001 creates `settings`); the in-isolate state still refuses writes.
    console.error("migration_failure_not_recorded", version);
  }
}

async function putSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, value)
    .run();
}

/** Highest applied migration version, or 0 before the ledger exists (used by /health). */
export async function schemaVersion(db: D1Database): Promise<number> {
  try {
    const row = await db.prepare("SELECT MAX(version) AS version FROM schema_migrations").first<{ version: number | null }>();
    return Number(row?.version ?? 0);
  } catch {
    return 0;
  }
}

function highestOf(ledger: Map<number, string>): number {
  let highest = 0;
  for (const version of ledger.keys()) highest = Math.max(highest, version);
  return highest;
}

/** The first embedded version whose applied checksum differs, or null. Versions this code does not embed are ignored. */
function driftedVersion(ledger: Map<number, string>): number | null {
  for (const migration of MIGRATIONS) {
    const applied = ledger.get(migration.version);
    if (applied !== undefined && applied !== migration.checksum) return migration.version;
  }
  return null;
}

async function ledgerChecksums(db: D1Database): Promise<Map<number, string>> {
  const rows = await db.prepare("SELECT version, checksum FROM schema_migrations").all<{ version: number; checksum: string }>();
  return new Map((rows.results ?? []).map((row) => [Number(row.version), String(row.checksum)]));
}

/** Splits a migration file into single statements; D1 batches take statements, not a script. */
export function statements(sql: string): string[] {
  const out: string[] = [];
  let current = "";
  let inString = false;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index]!;
    if (!inString && char === "-" && sql[index + 1] === "-") {
      while (index < sql.length && sql[index] !== "\n") index += 1;
      current += "\n";
      continue;
    }
    if (char === "'") {
      if (inString && sql[index + 1] === "'") {
        current += "''";
        index += 1;
        continue;
      }
      inString = !inString;
      current += char;
      continue;
    }
    if (char === ";" && !inString) {
      if (current.trim()) out.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}
