import assert from "node:assert/strict";
import { createPreviewCache, PREVIEW_FRESH_MS, PREVIEW_KEEP_MS } from "./preview-cache.ts";

let clock = 1_000;
const cache = createPreviewCache<{ n: number }>(() => clock);

assert.equal(cache.get("w", "q3"), null, "empty cache misses");

cache.set("w", "q3", { n: 1 });
assert.deepEqual(cache.get("w", "q3"), { value: { n: 1 }, fresh: true }, "new entry is fresh");
assert.equal(cache.get("other", "q3"), null, "keys are per Worker");

clock += PREVIEW_FRESH_MS + 1;
assert.deepEqual(cache.get("w", "q3"), { value: { n: 1 }, fresh: false }, "older entry is stale but still served");

cache.patch("w", "q3", (value) => ({ n: value.n + 1 }));
assert.deepEqual(cache.get("w", "q3"), { value: { n: 2 }, fresh: false }, "patch keeps age");
cache.patch("w", "missing", () => ({ n: 9 }));
assert.equal(cache.get("w", "missing"), null, "patch does not create entries");

clock += PREVIEW_KEEP_MS;
assert.equal(cache.get("w", "q3"), null, "expired entry is dropped");

cache.set("w", "a", { n: 1 });
cache.drop("w", "a");
assert.equal(cache.get("w", "a"), null, "drop removes");

console.log("preview-cache ok");
