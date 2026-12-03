import { createLaunchResources, launchMetadata, launchResourceName, readLaunchServices, rollbackLaunchResources } from "./launch-services.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function throws(fn: () => unknown, message: string): void {
  try {
    fn();
  } catch {
    return;
  }
  throw new Error(message);
}

// Parsing: names come from the Worker name, bindings are fixed
assertEqual(readLaunchServices({}, "shop"), [], "no services is fine");
assertEqual(
  readLaunchServices({ services: ["d1", "r2", "kv", "queues", "workers_ai"] }, "shop"),
  [
    { type: "d1", name: "shop-db", binding: "DB" },
    { type: "r2", name: "shop-files", binding: "BUCKET" },
    { type: "kv", name: "shop-kv", binding: "KV" },
    { type: "queues", name: "shop-jobs", binding: "QUEUE" },
    { type: "workers_ai", name: "ai", binding: "AI" },
  ],
  "template names",
);
assertEqual(
  readLaunchServices({ services: [{ type: "d1", name: "ignored", binding: "IGNORED" }] }, "shop"),
  [{ type: "d1", name: "shop-db", binding: "DB" }],
  "client names and bindings are ignored",
);
const long = "a".repeat(63);
assertEqual(launchResourceName(long, "r2").length <= 63, true, "long worker names are trimmed");
assertEqual(launchResourceName("ab-", "d1"), "ab-db", "no double dash");
throws(() => readLaunchServices({ services: ["hyperdrive"] }, "shop"), "hyperdrive is not a launch service");
throws(() => readLaunchServices({ services: ["durable_objects"] }, "shop"), "durable objects are not a launch service");
throws(() => readLaunchServices({ services: ["d1", "d1"] }, "shop"), "one per type");
throws(() => readLaunchServices({ services: "d1" }, "shop"), "services must be an array");

// Metadata carries every binding on the first upload
const meta = launchMetadata([
  { type: "d1", name: "shop-db", binding: "DB", resourceId: "uuid-1" },
  { type: "r2", name: "shop-files", binding: "BUCKET", resourceId: "shop-files" },
  { type: "kv", name: "shop-kv", binding: "KV", resourceId: "ns-1" },
  { type: "queues", name: "shop-jobs", binding: "QUEUE", resourceId: "shop-jobs" },
  { type: "workers_ai", name: "ai", binding: "AI", resourceId: "ai" },
]);
assertEqual(
  meta.bindings,
  [
    { type: "d1", name: "DB", database_id: "uuid-1" },
    { type: "r2_bucket", name: "BUCKET", bucket_name: "shop-files" },
    { type: "kv_namespace", name: "KV", namespace_id: "ns-1" },
    { type: "queue", name: "QUEUE", queue_name: "shop-jobs" },
    { type: "ai", name: "AI" },
  ],
  "metadata bindings",
);
assert(meta.main_module === "worker.js", "main module kept");

// Create stops on the first failure and reports what exists; rollback deletes in reverse.
type Call = { method: string; url: string };
const calls: Call[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  calls.push({ method, url });
  const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200, headers: { "content-type": "application/json" } });
  if (method === "POST" && url.endsWith("/d1/database")) return ok({ uuid: "uuid-1" });
  if (method === "POST" && url.endsWith("/r2/buckets")) {
    return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "boom" }] }), { status: 500 });
  }
  if (method === "DELETE") return ok(null);
  return ok([]);
}) as typeof fetch;

try {
  const made = await createLaunchResources("t", "acct", [
    { type: "d1", name: "shop-db", binding: "DB" },
    { type: "r2", name: "shop-files", binding: "BUCKET" },
  ]);
  assert(made.error, "r2 failure is reported");
  assertEqual(made.created.map((row) => row.type), ["d1"], "only d1 was created");
  const leftover = await rollbackLaunchResources("t", "acct", made.created);
  assertEqual(leftover, [], "rollback cleaned up");
  assert(calls.some((call) => call.method === "DELETE" && call.url.endsWith("/d1/database/uuid-1")), "d1 deleted on rollback");
} finally {
  globalThis.fetch = realFetch;
}

console.log("launch-services tests passed");
