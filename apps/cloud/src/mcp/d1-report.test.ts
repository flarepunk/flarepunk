import { runD1Report } from "./d1-report.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

type Row = Record<string, unknown>;
type Handler = (sql: string, signal: AbortSignal | null | undefined) => Promise<Response> | Response;

const realFetch = globalThis.fetch;
const realError = console.error;
console.error = () => {};

function d1(results: (sql: string) => Row[]): Handler {
  return (sql) => Response.json({ success: true, result: [{ results: results(sql) }] });
}

function table(columns: { name: string; type: string }[], rows: Row[]): Handler {
  return d1((sql) => {
    if (sql.includes("sqlite_master")) return [{ name: "items" }, { name: "other" }];
    if (sql.startsWith("PRAGMA")) return columns.map((column, cid) => ({ cid, ...column }));
    if (sql.includes("COUNT(*)")) return [{ total: rows.length }];
    return rows.map((row, index) => ({ _fp_rowid: index + 1, ...row }));
  });
}

async function run(handler: Handler, args: Record<string, unknown>) {
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => handler((JSON.parse(String(init?.body)) as { sql: string }).sql, init?.signal)) as typeof fetch;
  try {
    return await runD1Report({ token: "tok", cfAccountId: "acct", database: { id: "db1", name: "main" }, args });
  } finally {
    globalThis.fetch = realFetch;
  }
}

function refused(outcome: Awaited<ReturnType<typeof run>>, message: string, label: string): void {
  assert(!outcome.ok, `${label} should be refused`);
  assertEqual(outcome.message, message, label);
}

const cols = [{ name: "id", type: "INTEGER" }, { name: "note", type: "TEXT" }, { name: "pic", type: "BLOB" }];
const never: Handler = () => { throw new Error("fetch must not be called"); };

const cases: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => cases.push([name, fn]);

test("tables returns names and row counts", async () => {
  const outcome = await run(d1((sql) => (sql.includes("sqlite_master") ? [{ name: "items" }, { name: "other" }] : [{ name: "items", total: 4 }, { name: "other", total: 0 }])), { report: "tables" });
  assert(outcome.ok, "ok");
  assertEqual(JSON.stringify(outcome.result.columns), JSON.stringify(["table", "rows"]), "columns");
  assertEqual(JSON.stringify(outcome.result.rows), JSON.stringify([["items", 4], ["other", 0]]), "rows");
  assertEqual(typeof outcome.result.elapsed_ms, "number", "elapsed");
});

test("rows returns columns, array rows, total and elapsed_ms; blobs are excluded", async () => {
  const outcome = await run(table(cols, [{ id: 1, note: "a", pic: "xx" }, { id: 2, note: "b", pic: "yy" }]), { report: "rows", table: "items" });
  assert(outcome.ok, "ok");
  assertEqual(JSON.stringify(outcome.result.columns), JSON.stringify(["id", "note"]), "no blob column");
  assertEqual(JSON.stringify(outcome.result.rows), JSON.stringify([[1, "a"], [2, "b"]]), "rows are arrays without blobs");
  assertEqual(outcome.result.total, 2, "total");
  assertEqual(outcome.result.truncated, false, "not truncated");
  assertEqual(typeof outcome.result.elapsed_ms, "number", "elapsed");
});

test("invalid arguments are refused without calling Cloudflare", async () => {
  const f = { field: "id", op: "equals", value: "1" };
  refused(await run(never, { report: "rows", table: "items", page_size: 10 }), "page_size must be 25, 50 or 100", "page_size 10");
  refused(await run(never, { report: "rows", table: "items", page_size: 1000 }), "page_size must be 25, 50 or 100", "page_size 1000");
  refused(await run(never, { report: "rows", table: "items", filters: [f, f, f, f] }), "at most 3 filters", "four filters");
  assert(!(await run(never, { report: "rows", table: "items", filters: [{ ...f, op: "regex" }] })).ok, "unknown op");
  assert(!(await run(never, { report: "rows", table: "items", filters: [{ field: "id", op: "equals" }] })).ok, "missing value");
  assert(!(await run(never, { report: "rows", table: "items", filters: [{ op: "equals", value: "1" }] })).ok, "missing field");
  assert(!(await run(never, { report: "bogus" })).ok, "unknown report");
});

test("sort on a nonexistent column is refused", async () => {
  refused(await run(table(cols, []), { report: "rows", table: "items", sort: { field: "nope", dir: "asc" } }), "sort field is not a column", "sort");
});

test("sort on a blob column is refused", async () => {
  refused(await run(table(cols, []), { report: "rows", table: "items", sort: { field: "pic", dir: "asc" } }), "sort field is not a column", "blob sort");
});

test("unknown table maps to table not found", async () => {
  refused(await run(table(cols, []), { report: "rows", table: "missing" }), "table not found", "table");
});

test("a 2 KB cell is cut to 1 KB and marks truncated", async () => {
  const outcome = await run(table(cols, [{ id: 1, note: "x".repeat(2048) }]), { report: "rows", table: "items" });
  assert(outcome.ok, "ok");
  assertEqual((outcome.result.rows[0]?.[1] as string).length, 1024, "cell length");
  assertEqual(outcome.result.truncated, true, "truncated");
});

test("a body over 200 KB drops trailing rows and marks truncated", async () => {
  const wide = [{ name: "id", type: "INTEGER" }, { name: "a", type: "TEXT" }, { name: "b", type: "TEXT" }, { name: "c", type: "TEXT" }];
  const rows = Array.from({ length: 100 }, (_, id) => ({ id, a: "y".repeat(1024), b: "y".repeat(1024), c: "y".repeat(1024) }));
  const outcome = await run(table(wide, rows), { report: "rows", table: "items", page_size: 100 });
  assert(outcome.ok, "ok");
  assertEqual(outcome.result.truncated, true, "truncated");
  assert(outcome.result.rows.length > 0 && outcome.result.rows.length < 100, "fewer rows");
  assert(new TextEncoder().encode(JSON.stringify(outcome.result)).length <= 200_000, "fits in 200 KB");
});

test("a 401 from D1 maps to Cloudflare refused the request", async () => {
  refused(await run(() => Response.json({ success: false, errors: [{ code: 10000, message: "secret detail" }] }, { status: 401 }), { report: "tables" }), "Cloudflare refused the request", "401");
  const flagged = await run(() => Response.json({ success: false }, { status: 401 }), { report: "tables" });
  assert(!flagged.ok && flagged.unauthorized === true, "401 is flagged unauthorized");
  const forbidden = await run(() => Response.json({ success: false }, { status: 403 }), { report: "tables" });
  assert(!forbidden.ok && forbidden.unauthorized === undefined, "403 is not flagged");
});

test("a 500 from D1 maps to Cloudflare request failed", async () => {
  refused(await run(() => Response.json({ success: false }, { status: 500 }), { report: "tables" }), "Cloudflare request failed", "500");
});

test("a network error maps to unavailable", async () => {
  refused(await run(() => { throw new TypeError("fetch failed"); }, { report: "tables" }), "Cloudflare unavailable, retry", "network");
});

test("a hung fetch times out", async () => {
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = () => AbortSignal.abort(new DOMException("timed out", "TimeoutError"));
  try {
    const hung: Handler = (_sql, signal) => new Promise<Response>((_resolve, reject) => {
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
    refused(await run(hung, { report: "tables" }), "Cloudflare timed out", "timeout");
  } finally {
    AbortSignal.timeout = realTimeout;
  }
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`ok - ${name}`);
}
console.error = realError;
console.log("d1-report tests passed");
