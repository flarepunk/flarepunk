// Shared test double: a real SQL engine (node:sqlite, in memory) with the real cloud migrations applied,
// wrapped in the slice of D1Database the MCP code uses. Loaded dynamically because the Worker tsconfig has no Node types.
const nodeSqlite = "node:sqlite";
const nodeFs = "node:fs";
const nodePath = "node:path";
const { DatabaseSync } = (await import(nodeSqlite)) as { DatabaseSync: new (path: string) => SqliteDb };
const fs = (await import(nodeFs)) as { readdirSync(p: string): string[]; readFileSync(p: string, enc: string): string };
const path = (await import(nodePath)) as { join(...p: string[]): string };
const nodeCryptoName = "node:crypto";
type NodeHash = { update(data: string): NodeHash; digest(encoding: "hex"): string };
const nodeCrypto = (await import(nodeCryptoName)) as {
  createHash(algorithm: string): NodeHash;
  createHmac(algorithm: string, key: Uint8Array): NodeHash;
  hkdfSync(digest: string, ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): ArrayBuffer;
  createDecipheriv(
    algorithm: string,
    key: Uint8Array,
    iv: Uint8Array,
  ): { setAAD(data: Uint8Array): void; setAuthTag(tag: Uint8Array): void; update(data: Uint8Array, input: undefined, output: "utf8"): string; final(output: "utf8"): string };
};
declare const Buffer: { from(value: string | ArrayBuffer, encoding?: string): Uint8Array };

export type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): { get(...p: unknown[]): unknown; run(...p: unknown[]): { changes: number | bigint }; all(...p: unknown[]): unknown[] };
};

const migrationsDir = new URL("../../../../packages/core/migrations/cloud", (import.meta as unknown as { url: string }).url).pathname;

/** Applies every cloud migration, or only those sorting before `before` (a file-name prefix such as "0021"); apply the rest with `applyMigration`. */
export function createFakeD1(before?: string): { db: D1Database; sqlite: SqliteDb } {
  const sqlite = new DatabaseSync(":memory:");
  // fp_hash(key, purpose, value): the same keyed lookup hash as project-crypto.ts fieldHash, so SQL seeds and
  // assertions can address sealed rows, e.g. `WHERE name_hash = fp_hash('<key>', 'projects.name', 'shop')`.
  (sqlite as unknown as { function(name: string, options: object, fn: (...args: unknown[]) => unknown): void }).function(
    "fp_hash",
    { deterministic: true },
    (key: unknown, purpose: unknown, value: unknown) => projectHash(key as string | null, String(purpose), String(value)),
  );
  for (const file of fs.readdirSync(migrationsDir).filter((name) => name.endsWith(".sql") && (!before || name < before)).sort()) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }
  const make = (sql: string, params: unknown[]) => ({
    __sql: sql,
    __params: params,
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    run: async () => ({ success: true, meta: { changes: Number(sqlite.prepare(sql).run(...params).changes) } }),
    all: async () => ({ success: true, results: sqlite.prepare(sql).all(...params) }),
  });
  const db = {
    prepare: (sql: string) => ({ ...make(sql, []), bind: (...params: unknown[]) => make(sql, params) }),
    batch: async (statements: { __sql: string; __params: unknown[] }[]) => {
      sqlite.exec("BEGIN");
      try {
        for (const statement of statements) sqlite.prepare(statement.__sql).run(...statement.__params);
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

/** Synchronous twin of project-crypto.ts fieldHash for tests (HKDF + HMAC-SHA256, or plain SHA-256 without a key). */
export function projectHash(key: string | null | undefined, purpose: string, value: string): string {
  const data = `${purpose}\u0000${value}`;
  if (!key) return nodeCrypto.createHash("sha256").update(data).digest("hex");
  const derived = Buffer.from(nodeCrypto.hkdfSync("sha256", Buffer.from(key, "base64"), Buffer.from("flarepunk-project-fields"), Buffer.from("hmac-v1"), 32));
  return nodeCrypto.createHmac("sha256", derived).update(data).digest("hex");
}

/**
 * Synchronous twin of project-crypto.ts openField for test assertions: opens a `p1.` value with `key`, and passes
 * anything else (plaintext written without a key, or null) through.
 */
export function projectOpen(key: string | null | undefined, purpose: string, value: string | null): string | null {
  if (value === null || !value.startsWith("p1.") || !key) return value;
  const [, iv, data] = value.split(".");
  const derived = Buffer.from(nodeCrypto.hkdfSync("sha256", Buffer.from(key, "base64"), Buffer.from("flarepunk-project-fields"), Buffer.from("aes-v1"), 32));
  const bytes = Buffer.from(data!, "base64");
  const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", derived, Buffer.from(iv!, "base64"));
  decipher.setAAD(Buffer.from(purpose));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  return decipher.update(bytes.subarray(0, bytes.length - 16), undefined, "utf8") + decipher.final("utf8");
}

/** Applies one cloud migration by file-name prefix (for example "0021") to a database from `createFakeD1(before)`. */
export function applyMigration(sqlite: SqliteDb, prefix: string): void {
  const file = fs.readdirSync(migrationsDir).find((name) => name.startsWith(`${prefix}_`) && name.endsWith(".sql"));
  if (!file) throw new Error(`no migration ${prefix}`);
  sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
}

/** Inserts an MCP access token row (token_hash is the sha256 hex of the bearer); lives here because check-boundaries keeps access_tokens SQL inside mcp/. */
export function seedAccessToken(sqlite: SqliteDb, row: { tokenHash: string; accountId: string; orgId: string; connectionId: string; createdAt: string }): void {
  sqlite
    .prepare("INSERT INTO access_tokens (token_hash, client_id, account_id, org_id, connection_id, expires_at, created_at) VALUES (?, 'client-1', ?, ?, ?, '2999-01-01T00:00:00.000Z', ?)")
    .run(row.tokenHash, row.accountId, row.orgId, row.connectionId, row.createdAt);
}
