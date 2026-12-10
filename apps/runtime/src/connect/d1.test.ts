import { buildWriteBatch, databaseWrites, isJsonColumn, parseCellWrite } from "./d1.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function assertThrows(fn: () => unknown, message: string): void {
  try {
    fn();
  } catch (error) {
    assert(error instanceof Error && error.message === message, `expected ${message}`);
    return;
  }
  throw new Error(`expected ${message}`);
}

const columns = [
  { name: "name", type: "TEXT" },
  { name: "age", type: "INTEGER" },
  { name: "seen", type: "DATE" },
  { name: "meta", type: "JSON" },
  { name: "blob", type: "BLOB" },
];

function written(type: string, raw: unknown): string | null {
  const parsed = parseCellWrite({ type }, raw);
  if (!parsed.ok) throw new Error(`${type} ${String(raw)}: ${parsed.error}`);
  return parsed.value;
}

function rejected(type: string, raw: unknown): string {
  const parsed = parseCellWrite({ type }, raw);
  if (parsed.ok) throw new Error(`${type} ${String(raw)} was accepted`);
  return parsed.error;
}

assert(isJsonColumn("JSON"), "JSON columns are json");
assert(!isJsonColumn("TEXT"), "TEXT is not json");
assertEqual(written("INTEGER", "12"), "12", "number accepted");
assertEqual(written("INTEGER", ""), null, "blank number is null");
assertEqual(rejected("INTEGER", "no"), "wrong type", "bad number");
assertEqual(rejected("DATE", "yesterday"), "invalid date", "bad date");
assertEqual(written("DATE", "2024-01-02"), "2024-01-02", "date accepted");
assertEqual(rejected("JSON", "{"), "invalid json", "bad json");
assertEqual(written("JSON", "null"), "null", "json null is a value");
assertEqual(written("JSON", ""), null, "blank json is null");
assertEqual(written("TEXT", ""), "", "blank text stays empty");
assertEqual(rejected("TEXT", null), "wrong type", "text cannot be null");

const batch = buildWriteBatch("users", columns, [{ rowid: 4, cells: { name: "ada", age: "", meta: "{\"ok\":true}" } }], [9]);
assertEqual(batch[0]?.sql, `UPDATE "users" SET "name" = ?, "age" = NULL, "meta" = ? WHERE rowid = ?`, "update sql");
assertEqual(JSON.stringify(batch[0]?.params), JSON.stringify(["ada", "{\"ok\":true}", "4"]), "values are params");
assertEqual(batch[1]?.sql, `DELETE FROM "users" WHERE rowid = ?`, "delete sql");
assert(!batch[0]?.sql.includes("ada"), "value is not interpolated");

const quoted = buildWriteBatch(`o"w`, [{ name: `a"b`, type: "TEXT" }], [{ rowid: 1, cells: { [`a"b`]: "x" } }], []);
assertEqual(quoted[0]?.sql, `UPDATE "o""w" SET "a""b" = ? WHERE rowid = ?`, "identifiers are quoted");

assertThrows(() => buildWriteBatch("users", columns, [{ rowid: 1, cells: { blob: "x" } }], []), "invalid_input");
assertThrows(() => buildWriteBatch("users", columns, [{ rowid: 1, cells: { age: "nope" } }], []), "invalid_value");
assertThrows(() => databaseWrites({}), "invalid_input");
assertThrows(() => databaseWrites({ table: "users", updates: [{ rowid: 1, cells: { age: 1 } }, { rowid: 1, cells: { age: 2 } }] }), "invalid_input");

const parsed = databaseWrites({ table: "users", deletes: [3, 3], updates: [{ rowid: 8, cells: { name: "a" } }] });
assertEqual(parsed.deletes.length, 1, "duplicate deletes collapse");
assertEqual(parsed.updates[0]?.rowid, 8, "update rowid kept");

const realFetch = globalThis.fetch;
const seen: string[] = [];
globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  const sql = (JSON.parse(String(init?.body)) as { sql: string }).sql;
  seen.push(sql);
  const results = sql.includes("sqlite_master")
    ? [{ name: "a" }, { name: "b\"q" }]
    : [{ name: "a", total: 3 }, { name: "b\"q", total: "0" }];
  return Response.json({ success: true, result: [{ results }] });
}) as typeof fetch;
const { tableRowCounts } = await import("./d1.ts");
const counts = await tableRowCounts("t", "acct", "db");
globalThis.fetch = realFetch;
assertEqual(JSON.stringify(counts), JSON.stringify([{ table: "a", rows: 3 }, { table: "b\"q", rows: 0 }]), "table row counts");
assert(seen[1]?.includes(`FROM "b""q"`), "table identifiers are quoted in counts");
