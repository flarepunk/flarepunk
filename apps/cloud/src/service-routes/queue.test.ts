import { actionKind, hourBars, outcomeKind, queueBindingId } from "./queue.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(queueBindingId("order-events"), "order-events", "queue name");
assertEqual(queueBindingId("8f3c21e0aaaa4be7a1b2c3d4e5f6a71d"), "8f3c21e0aaaa4be7a1b2c3d4e5f6a71d", "queue id");
assertEqual(queueBindingId("../etc"), null, "path id rejected");
assertEqual(queueBindingId("abc?x=1"), null, "query id rejected");
assertEqual(queueBindingId(""), null, "empty id rejected");
assertEqual(queueBindingId(12), null, "non-string id rejected");

assertEqual(actionKind("WriteMessage"), "write", "write action");
assertEqual(actionKind("read"), "read", "read action");
assertEqual(actionKind("DeleteMessage"), "delete", "delete action");
assertEqual(actionKind("list"), null, "unknown action");

assertEqual(outcomeKind("success"), "success", "acked");
assertEqual(outcomeKind("fail"), "fail", "fail");
assertEqual(outcomeKind("DLQ"), "dlq", "dlq");
assertEqual(outcomeKind("write"), null, "action is not outcome");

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

console.log("service-routes/queue.test.ts ok");
