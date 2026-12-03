import { databaseId, hourBars, replicationMode } from "./d1.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(databaseId("8f3c2a91-aaaa-bbbb-cccc-dddddddd4be7"), "8f3c2a91-aaaa-bbbb-cccc-dddddddd4be7", "uuid id");
assertEqual(databaseId("acme_db"), "acme_db", "safe id");
assertEqual(databaseId("../etc"), null, "path id rejected");
assertEqual(databaseId("abc?x=1"), null, "query id rejected");
assertEqual(databaseId(""), null, "empty id rejected");
assertEqual(databaseId(12), null, "non-string id rejected");

assertEqual(replicationMode("auto"), "auto", "auto mode");
assertEqual(replicationMode("disabled"), "disabled", "disabled mode");
assertEqual(replicationMode("manual"), null, "unknown mode");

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

console.log("service-routes/d1.test.ts ok");
