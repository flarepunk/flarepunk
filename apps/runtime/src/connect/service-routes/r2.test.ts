import { actionClass, errorKind, hourBars, r2BucketId } from "./r2.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(r2BucketId("media-uploads"), "media-uploads", "bucket name");
assertEqual(r2BucketId("a"), null, "short bucket");
assertEqual(r2BucketId("../secret"), null, "path id rejected");
assertEqual(r2BucketId("abc?x=1"), null, "query id rejected");
assertEqual(r2BucketId(""), null, "empty id rejected");
assertEqual(r2BucketId(12), null, "non-string id rejected");

assertEqual(actionClass("PutObject"), "a", "class a put");
assertEqual(actionClass("ListObjects"), "a", "class a list");
assertEqual(actionClass("GetObject"), "b", "class b get");
assertEqual(actionClass("HeadObject"), "b", "class b head");
assertEqual(actionClass("DeleteObject"), "free", "delete is free");
assertEqual(actionClass("UnknownOp"), null, "unknown action");

assertEqual(errorKind("userError"), "user", "user error");
assertEqual(errorKind("internal_error"), "internal", "internal error");
assertEqual(errorKind("success"), null, "success is not error");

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

console.log("service-routes/r2.test.ts ok");
