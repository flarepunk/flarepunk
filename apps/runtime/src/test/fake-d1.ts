// Runtime test doubles: a real SQL engine (node:sqlite, in memory) with the runtime migrations applied from disk,
// wrapped in the slice of D1Database the Worker uses, plus an in-memory KVNamespace. Tests live outside the
// Worker tsconfig, so Node's types are available here.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../migrations-data.ts";

export const migrationsDir = new URL("../../../../packages/core/migrations/runtime", import.meta.url).pathname;

export function migrationFiles(): string[] {
  return readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

export function migrationSql(name: string): string {
  return readFileSync(join(migrationsDir, name), "utf8");
}

export function applyMigrationFiles(sqlite: DatabaseSync): void {
  for (const name of migrationFiles()) sqlite.exec(migrationSql(name));
}

export type FakeD1 = { db: D1Database; sqlite: DatabaseSync };

/**
 * A statement hook, so a test can interleave a second migrator or steal a lease between two statements of the first one.
 * It runs after the statement has executed, before its promise resolves.
 */
export type D1Hook = (sql: string, params: unknown[]) => void;

/** A database with no schema, for migrator tests. */
export function createEmptyD1(hook?: D1Hook): FakeD1 {
  return wrap(new DatabaseSync(":memory:"), hook);
}

/** A database with every bundled runtime migration applied and the schema_migrations ledger seeded, like a booted runtime. */
export function createRuntimeD1(): FakeD1 {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrationFiles(sqlite);
  sqlite.exec(
    "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)",
  );
  const insert = sqlite.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)");
  for (const migration of MIGRATIONS) {
    insert.run(migration.version, migration.name, migration.checksum, new Date(0).toISOString());
  }
  return wrap(sqlite);
}

/** A second D1 handle on the same database, for "two migrators, one database" tests. */
export function shareD1(sqlite: DatabaseSync, hook?: D1Hook): FakeD1 {
  return wrap(sqlite, hook);
}

function wrap(sqlite: DatabaseSync, hook?: D1Hook): FakeD1 {
  const make = (sql: string, params: unknown[]) => ({
    __sql: sql,
    __params: params,
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    run: async () => {
      const result = sqlite.prepare(sql).run(...params);
      hook?.(sql, params);
      return { success: true, meta: { changes: Number(result.changes) } };
    },
    all: async () => {
      const results = sqlite.prepare(sql).all(...params);
      hook?.(sql, params);
      return { success: true, results };
    },
  });
  const db = {
    prepare: (sql: string) => ({ ...make(sql, []), bind: (...params: unknown[]) => make(sql, params) }),
    batch: async (statements: { __sql: string; __params: unknown[] }[]) => {
      sqlite.exec("BEGIN");
      try {
        for (const statement of statements) {
          sqlite.prepare(statement.__sql).run(...statement.__params);
          hook?.(statement.__sql, statement.__params);
        }
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      return [];
    },
  };
  return { db: db as unknown as D1Database, sqlite };
}

export type FakeKvEntry = { value: string | ArrayBuffer; metadata: unknown; expiresAt: number | null };
export type FakeKv = { kv: KVNamespace; data: Map<string, FakeKvEntry>; puts: string[] };

/** KV with bytes, metadata, TTL and a write log: the screenshot cache depends on all four. */
export function createFakeKv(): FakeKv {
  const data = new Map<string, FakeKvEntry>();
  const puts: string[] = [];
  const live = (key: string): FakeKvEntry | null => {
    const entry = data.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      data.delete(key);
      return null;
    }
    return entry;
  };
  const read = (entry: FakeKvEntry, type?: string): unknown => {
    if (type === "arrayBuffer") {
      return typeof entry.value === "string" ? new TextEncoder().encode(entry.value).buffer : entry.value;
    }
    const text = typeof entry.value === "string" ? entry.value : new TextDecoder().decode(entry.value);
    return type === "json" ? JSON.parse(text) : text;
  };
  const kv = {
    put: async (key: string, value: string | ArrayBuffer, options?: { expirationTtl?: number; metadata?: unknown }) => {
      puts.push(key);
      data.set(key, {
        value,
        metadata: options?.metadata ?? null,
        expiresAt: options?.expirationTtl ? Date.now() + options.expirationTtl * 1000 : null,
      });
    },
    get: async (key: string, type?: string) => {
      const entry = live(key);
      return entry ? read(entry, type) : null;
    },
    getWithMetadata: async (key: string, type?: string) => {
      const entry = live(key);
      return entry ? { value: read(entry, type), metadata: entry.metadata ?? null } : { value: null, metadata: null };
    },
    delete: async (key: string) => void data.delete(key),
    list: async ({ prefix = "" }: { prefix?: string } = {}) => ({
      keys: [...data.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  };
  return { kv: kv as unknown as KVNamespace, data, puts };
}
