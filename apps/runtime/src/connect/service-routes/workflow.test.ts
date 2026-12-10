import { bucketIndex, countsOf, durationMs, foldBuckets, instanceId, rangeOf, retentionBounds, statusOf, stepLimit, workflowName } from "./workflow.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(workflowName("order-events"), "order-events", "workflow name");
assertEqual(workflowName("My.Workflow_1"), "My.Workflow_1", "punctuated name");
assertEqual(workflowName("a"), "a", "single char name");
assertEqual(workflowName("a".repeat(64)), "a".repeat(64), "64 char name");
assertEqual(workflowName(""), null, "empty name rejected");
assertEqual(workflowName("../etc"), null, "dot-prefixed name rejected");
assertEqual(workflowName("a/b"), null, "slash name rejected");
assertEqual(workflowName("abc?x=1"), null, "query name rejected");
assertEqual(workflowName("a b"), null, "space name rejected");
assertEqual(workflowName("-lead"), null, "leading dash name rejected");
assertEqual(workflowName("a".repeat(65)), null, "65 char name rejected");
assertEqual(workflowName(12), null, "non-string name rejected");

const uuid = "9336d3b1-5cf5-4bdc-b8b8-12a5c3967e24";
assertEqual(instanceId(uuid), uuid, "uuid instance id");
assertEqual(instanceId("instance:1"), "instance:1", "colon instance id");
assertEqual(instanceId("a".repeat(271)), "a".repeat(271), "271 char instance id");
assertEqual(instanceId(""), null, "empty instance id rejected");
assertEqual(instanceId("../etc"), null, "path instance id rejected");
assertEqual(instanceId("a".repeat(272)), null, "272 char instance id rejected");
assertEqual(instanceId(12), null, "non-string instance id rejected");

assertEqual(statusOf("queued"), "queued", "queued status");
assertEqual(statusOf("running"), "running", "running status");
assertEqual(statusOf("paused"), "paused", "paused status");
assertEqual(statusOf("errored"), "errored", "errored status");
assertEqual(statusOf("terminated"), "terminated", "terminated status");
assertEqual(statusOf("complete"), "complete", "complete status");
assertEqual(statusOf("waiting"), "waiting", "waiting status");
assertEqual(statusOf("waitingForPause"), "waitingForPause", "waitingForPause status");
assertEqual(statusOf("rollingBack"), "rollingBack", "rollingBack status");
assertEqual(statusOf("finished"), null, "unknown status rejected");
assertEqual(statusOf(undefined), null, "missing status rejected");

assertEqual(rangeOf(undefined), "24h", "default range");
assertEqual(rangeOf("7d"), "7d", "7d range");
assertEqual(rangeOf("30d"), "30d", "30d range");
assertEqual(rangeOf("90d"), null, "unknown range rejected");

assertEqual(durationMs(300_000), 300_000, "numeric milliseconds");
assertEqual(durationMs(2_592_000_000), 2_592_000_000, "numeric ceiling");
assertEqual(durationMs("5 minutes"), 300_000, "minutes string");
assertEqual(durationMs("1h"), 3_600_000, "hour shorthand");
assertEqual(durationMs("7 days"), 604_800_000, "days string");
assertEqual(durationMs("30d"), 2_592_000_000, "days shorthand");
assertEqual(durationMs("10s"), 10_000, "seconds shorthand");
assertEqual(durationMs("250ms"), 250, "millisecond shorthand");
assertEqual(durationMs("2 weeks"), 1_209_600_000, "weeks string");
assertEqual(durationMs("nonsense"), null, "garbage duration rejected");
assertEqual(durationMs(null), null, "null duration rejected");

assertEqual(retentionBounds(3_600_000), 3_600_000, "min retention");
assertEqual(retentionBounds(2_592_000_000), 2_592_000_000, "max retention");
assertEqual(retentionBounds(3_599_999), null, "below min rejected");
assertEqual(retentionBounds(2_592_000_001), null, "above max rejected");
assertEqual(retentionBounds("1 hour"), 3_600_000, "string retention");
assertEqual(retentionBounds("10 minutes"), null, "short string retention rejected");

assertEqual(stepLimit(1), 1, "min steps");
assertEqual(stepLimit(25_000), 25_000, "max steps");
assertEqual(stepLimit("1000"), 1000, "numeric string steps");
assertEqual(stepLimit(0), null, "zero steps rejected");
assertEqual(stepLimit(25_001), null, "too many steps rejected");
assertEqual(stepLimit(2.5), null, "fractional steps rejected");

const counts = countsOf({ complete: 12, errored: 3, waiting: 2, waitingForPause: 5, running: "7", mystery: 4 });
assertEqual(counts.complete, 12, "complete count");
assertEqual(counts.errored, 3, "errored count");
assertEqual(counts.waiting, 7, "waiting folds waitingForPause");
assertEqual(counts.running, 7, "numeric string count coerced");
assertEqual(counts.total, 33, "total sums every value including unknown keys");
assertEqual(counts.queued, null, "missing status stays null");
assertEqual(counts.paused, null, "missing paused stays null");
assertEqual(counts.rollingBack, null, "missing rollingBack stays null");
assertEqual(counts.terminated, null, "missing terminated stays null");
assertEqual(countsOf(undefined).total, null, "missing map has no total");
assertEqual(countsOf({}).total, null, "empty map has no total");
assertEqual(countsOf({ complete: 0 }).total, 0, "zero-only map totals zero");
assertEqual(countsOf({ complete: 0 }).complete, 0, "zero-only map keeps zero");
assertEqual(countsOf({ bogus: "x" }).complete, null, "garbage map has no counts");

const end24 = new Date("2026-11-16T18:00:00.000Z");
const bars24 = foldBuckets(
  [
    { at: "2026-11-16T18:00:00.000Z", value: 5 },
    { at: "2026-11-16T17:00:00.000Z", value: 2 },
    { at: "2026-11-15T19:00:00.000Z", value: 9 },
  ],
  end24,
  3_600_000,
  24,
);
assertEqual(bars24.length, 24, "24 hourly buckets");
assertEqual(bars24[23], 5, "current hour");
assertEqual(bars24[22], 2, "previous hour");
assertEqual(bars24[0], 9, "oldest hour");
assert(bars24.slice(1, 22).every((value) => value === 0), "other hours empty");

const end7 = new Date("2026-11-16T18:23:00.000Z");
const bars7 = foldBuckets(
  [
    { at: "2026-11-16T18:00:00.000Z", value: 1 },
    { at: "2026-11-16T12:00:00.000Z", value: 2 },
    { at: "2026-11-16T00:00:00.000Z", value: 3 },
    { at: "2026-11-15T19:00:00.000Z", value: 4 },
    { at: "2026-11-09T19:00:00.000Z", value: 8 },
    { at: "2026-11-09T18:00:00.000Z", value: 99 },
  ],
  end7,
  21_600_000,
  28,
);
assertEqual(bars7.length, 28, "28 six-hour buckets");
assertEqual(bars7[27], 1, "newest six-hour bucket");
assertEqual(bars7[26], 2, "previous six-hour bucket");
assertEqual(bars7[24], 7, "hours fold and sum into one six-hour bucket");
assertEqual(bars7[0], 8, "oldest six-hour bucket");
assertEqual(bars7[1], 0, "window edge dropped outside");
assert(bars7.slice(2, 24).every((value) => value === 0), "middle six-hour buckets empty");

const end30 = new Date("2026-11-16T18:00:00.000Z");
const bars30 = foldBuckets(
  [
    { at: "2026-11-16", value: 5 },
    { at: "2026-11-15", value: 4 },
    { at: "2026-11-14", value: 3 },
    { at: "2026-10-18", value: 6 },
    { at: "2026-10-17", value: 99 },
  ],
  end30,
  86_400_000,
  30,
);
assertEqual(bars30.length, 30, "30 daily buckets");
assertEqual(bars30[29], 5, "today bucket");
assertEqual(bars30[28], 4, "yesterday bucket");
assertEqual(bars30[27], 3, "two days ago bucket");
assertEqual(bars30[0], 6, "oldest day bucket");
assert(bars30.slice(1, 27).every((value) => value === 0), "middle days empty");

assertEqual(bucketIndex(Date.parse("2026-11-16T17:00:00Z"), Date.parse("2026-11-16T18:30:00Z"), 3_600_000, 24), 22, "bucket index for past hour");
assertEqual(bucketIndex(Date.parse("2026-11-16T19:00:00Z"), Date.parse("2026-11-16T18:30:00Z"), 3_600_000, 24), null, "future bucket dropped");
assertEqual(bucketIndex(Date.parse("2026-11-16T18:00:00Z"), Date.parse("2026-11-16T18:30:00Z"), 3_600_000, 24), 23, "current bucket");

console.log("service-routes/workflow.test.ts ok");
