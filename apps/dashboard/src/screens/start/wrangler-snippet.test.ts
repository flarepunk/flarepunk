import { wranglerSnippet } from "./wrangler-snippet.ts";

function assertEqual<T>(actual: T, expected: T, message: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const base = { scriptName: "shop", compatibilityDate: "2025-09-01" };

const empty = JSON.parse(wranglerSnippet({ ...base, resources: [] }));
assertEqual(Object.keys(empty), ["$schema", "name", "main", "compatibility_date"], "empty has header only");

const full = JSON.parse(
  wranglerSnippet({
    ...base,
    resources: [
      { type: "d1", name: "shop-db", binding: "DB", resourceId: "uuid-1" },
      { type: "r2", name: "shop-files", binding: "BUCKET", resourceId: "shop-files" },
      { type: "kv", name: "shop-kv", binding: "KV", resourceId: "ns-1" },
      { type: "queues", name: "shop-jobs", binding: "QUEUE", resourceId: "shop-jobs" },
      { type: "workers_ai", name: "ai", binding: "AI", resourceId: "ai" },
    ],
  }),
);
assertEqual(full.d1_databases, [{ binding: "DB", database_name: "shop-db", database_id: "uuid-1" }], "d1");
assertEqual(full.r2_buckets, [{ binding: "BUCKET", bucket_name: "shop-files" }], "r2");
assertEqual(full.kv_namespaces, [{ binding: "KV", id: "ns-1" }], "kv");
assertEqual(full.queues, { producers: [{ binding: "QUEUE", queue: "shop-jobs" }] }, "queues");
assertEqual(full.ai, { binding: "AI" }, "ai");

// Cached overview bindings use Cloudflare types.
const cached = JSON.parse(
  wranglerSnippet({
    ...base,
    resources: [
      { type: "kv_namespace", name: "sessions", binding: "SESSIONS", resourceId: "ns-2" },
      { type: "r2_bucket", name: "files", binding: "FILES", resourceId: "files" },
      { type: "durable_object_namespace", name: "Room", binding: "ROOM", resourceId: "Room" },
    ],
  }),
);
assertEqual(cached.kv_namespaces, [{ binding: "SESSIONS", id: "ns-2" }], "cached kv");
assertEqual(cached.r2_buckets, [{ binding: "FILES", bucket_name: "files" }], "cached r2");
assertEqual(cached.durable_objects, undefined, "unsupported types are skipped");

console.log("wrangler-snippet tests passed");
