import { databaseRegion } from "./scan.ts";
import { kvKey, kvWrites } from "./kv.ts";
import { vectorRows } from "./vectorize.ts";
import { utf8Text } from "./cf-account.ts";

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
    assert(error instanceof Error && error.message === message, `expected ${message}, got ${error instanceof Error ? error.message : "unknown"}`);
    return;
  }
  throw new Error(`expected ${message}`);
}

assertEqual(databaseRegion({ running_in_region: "ENAM" }), "ENAM", "running_in_region should be the location");
assertEqual(databaseRegion({ running_in_region: "  " }), null, "blank region should be null");
assertEqual(databaseRegion({}), null, "missing region should be null");
assertEqual(databaseRegion(null), null, "null row should be null");

assertEqual(kvKey("a/b?c%"), "a/b?c%", "kv keys may contain path characters");
assertEqual(kvKey(""), null, "empty kv key should be rejected");
assertEqual(kvKey("x".repeat(513)), null, "kv key over 512 bytes should be rejected");

const writes = kvWrites({ updates: [{ key: "session/1", value: "ok" }], deletes: ["old?key"] });
assertEqual(writes.updates[0]?.key, "session/1", "update key should survive");
assertEqual(writes.deletes[0], "old?key", "delete key should survive");
assertThrows(() => kvWrites({ updates: [{ key: "k", value: "x".repeat(32 * 1024 + 1) }] }), "invalid_input");

assertEqual(utf8Text(new TextEncoder().encode("ok")), "ok", "utf-8 text should decode");
assertEqual(utf8Text(Uint8Array.of(0xff)), null, "invalid utf-8 should be rejected");

const rows = vectorRows(["a"], [{ id: "a", values: [0.1, 0.2, 0.3], metadata: { url: "https://example.com" } }]);
assertEqual(rows[0]?.dimensions, 3, "dimensions should be the value length");
assertEqual(rows[0]?.metadata, "{\"url\":\"https://example.com\"}", "metadata should be json");
assert(!JSON.stringify(rows).includes("0.1"), "vector values must not leave the server");
