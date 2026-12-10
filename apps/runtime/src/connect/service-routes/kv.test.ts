import { actionType, hourBars, isFailedStatus, isHotCache, kvNamespaceId } from "./kv.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(kvNamespaceId("c71e0b4d92fa4be7a1b2c3d4e5f67890"), "c71e0b4d92fa4be7a1b2c3d4e5f67890", "hex id");
assertEqual(kvNamespaceId("acme_cache"), "acme_cache", "safe id");
assertEqual(kvNamespaceId("../etc"), null, "path id rejected");
assertEqual(kvNamespaceId("abc?x=1"), null, "query id rejected");
assertEqual(kvNamespaceId(""), null, "empty id rejected");
assertEqual(kvNamespaceId(12), null, "non-string id rejected");

assertEqual(actionType("read"), "read", "read action");
assertEqual(actionType("WRITE"), "write", "write action");
assertEqual(actionType("delete"), "delete", "delete action");
assertEqual(actionType("list"), "list", "list action");
assertEqual(actionType("other"), null, "unknown action");

assertEqual(isFailedStatus("429"), true, "http failed");
assertEqual(isFailedStatus("error"), true, "error status");
assertEqual(isFailedStatus("success"), false, "success status");
assertEqual(isFailedStatus("read"), false, "action is not failure");

assertEqual(isHotCache("hit"), true, "hot hit");
assertEqual(isHotCache("MISS"), false, "cold miss");
assertEqual(isHotCache("read"), null, "unknown cache");

const end = new Date("2026-11-16T18:00:00.000Z");
const bars = hourBars(
  [
    { hour: "2026-11-16T18:00:00.000Z", value: 5 },
    { hour: "2026-11-16T17:10:00.000Z", value: 2 },
    { hour: "2026-11-15T19:00:00.000Z", value: 9 },
  ],
  end,
);
assertEqual(bars.length, 24, "24 hourly buckets");
assertEqual(bars[23], 5, "current hour");
assertEqual(bars[22], 2, "previous hour");
assertEqual(bars[0], 9, "24h ago hour");
assert(bars.slice(1, 22).every((value) => value === 0), "other hours empty");

console.log("service-routes/kv.test.ts ok");
