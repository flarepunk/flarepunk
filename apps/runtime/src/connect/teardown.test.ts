import { boundResources, classifyResources, isTarget, type Target } from "./teardown.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}: expected ${e}, got ${a}`);
}

const d1 = (id: string) => ({ type: "d1", name: "DB", database_id: id });
const kv = (id: string) => ({ type: "kv_namespace", name: "KV", namespace_id: id });
const queue = (name: string) => ({ type: "queue", name: "Q", queue_name: name });
const r2 = (name: string) => ({ type: "r2_bucket", name: "B", bucket_name: name });

function statusOf(targets: Target[], holders: Parameters<typeof classifyResources>[0]["holders"], partial = false, consumers?: Map<string, string[]>) {
  return Object.fromEntries(classifyResources({ targets, holders, partial, queueConsumers: consumers }).map((row) => [row.key, row.status]));
}

assertEqual(boundResources([d1("a"), kv("b"), queue("q"), r2("r"), { type: "ai", name: "AI" }]).map((row) => `${row.kind}:${row.id}`), ["d1:a", "kv:b", "queue:q", "r2:r"], "bound kinds");

// Preview scope matches only that preview.
const preview: Target[] = [{ script: "app", preview: "q3", kind: "preview" }];
assertEqual(isTarget({ script: "app", preview: "q3" }, preview), true, "preview target");
assertEqual(isTarget({ script: "app", preview: "q4" }, preview), false, "sibling preview not target");
assertEqual(isTarget({ script: "app" }, preview), false, "production not target for preview scope");

// Shared-resources shape: q3 and q4 share D1 + queue. Deleting q3 keeps both.
assertEqual(
  statusOf(preview, [
    { holder: { script: "app", preview: "q3" }, bindings: [d1("db"), queue("wq")] },
    { holder: { script: "app", preview: "q4" }, bindings: [d1("db"), queue("wq")] },
  ]),
  { "d1:db": "in_use", "queue:wq": "in_use" },
  "shared between sibling previews",
);

// Preview-only resource is deletable.
assertEqual(
  statusOf(preview, [
    { holder: { script: "app", preview: "q3" }, bindings: [kv("only")] },
    { holder: { script: "app" }, bindings: [d1("db")] },
  ]),
  { "kv:only": "delete" },
  "preview-only resource",
);

// Project scope: Worker + all its previews are targets; another Worker's preview keeps the resource.
const project: Target[] = [{ script: "app", kind: "primary" }, { script: "app-staging", kind: "environment" }];
assertEqual(
  statusOf(project, [
    { holder: { script: "app" }, bindings: [d1("db"), kv("cache")] },
    { holder: { script: "app", preview: "feat" }, bindings: [d1("db"), r2("media")] },
    { holder: { script: "app-staging" }, bindings: [kv("cache")] },
    { holder: { script: "other", preview: "x" }, bindings: [d1("db")] },
  ]),
  { "kv:cache": "delete", "r2:media": "delete", "d1:db": "in_use" },
  "project scope with outside preview",
);

// Environment scope: production still binds it.
assertEqual(
  statusOf([{ script: "app-staging", kind: "environment" }], [
    { holder: { script: "app" }, bindings: [d1("db")] },
    { holder: { script: "app-staging" }, bindings: [d1("db"), kv("stage")] },
  ]),
  { "kv:stage": "delete", "d1:db": "in_use" },
  "environment scope keeps production resource",
);

// Partial inventory never deletes an apparently-unused resource.
assertEqual(statusOf(preview, [{ holder: { script: "app", preview: "q3" }, bindings: [kv("only")] }], true), { "kv:only": "unverified" }, "partial");

// Queue consumer outside the targets keeps the queue.
assertEqual(
  statusOf(preview, [{ holder: { script: "app", preview: "q3" }, bindings: [queue("jobs")] }], false, new Map([["jobs", ["worker-b"]]])),
  { "queue:jobs": "in_use" },
  "queue consumer",
);

console.log("teardown tests ok");
