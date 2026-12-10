import { buildObservabilityFilters, mapLogEvent, mapTailInvocation, parseLogFilter } from "./worker-logs.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const filter = parseLogFilter(new URLSearchParams("q=timeout&errors=1"));
assertEqual(filter.q, "timeout", "q");
assertEqual(filter.errors, true, "errors");

const filters = buildObservabilityFilters("acme-web", filter);
const service = filters[0];
assert(service && "key" in service && service.key === "$metadata.service", "service key");
assert(filters.some((row) => "key" in row && row.key === "$metadata.message"), "search filter");
assert(filters.some((row) => "kind" in row && row.kind === "group"), "errors group");

const event = mapLogEvent({
  $metadata: { id: "evt_1", timestamp: 1_700_000_000_000, level: "error", message: "boom" },
  $workers: { outcome: "exception", cpuTimeMs: 12, event: { request: { method: "GET", url: "https://acme.example/x" }, response: { status: 500 } } },
});
assert(event, "mapped event");
assertEqual(event.id, "evt_1", "id");
assertEqual(event.level, "error", "level");
assertEqual(event.path, "/x", "path");
assertEqual(event.status, 500, "status");
assertEqual(mapLogEvent({ $metadata: { message: "no id" } }), null, "rejects missing id");

const observed = mapLogEvent({
  timestamp: 1_713_283_200_000,
  $metadata: { id: "evt_cf", level: "info", message: "0 * * * *", origin: "cron" },
  $workers: {
    eventType: "cron",
    scriptName: "acme-games-consumer",
    event: { cron: "0 * * * *", scheduledTime: 1_713_283_200_000 },
  },
});
assert(observed, "mapped observability event");
assertEqual(observed.timestamp, 1_713_283_200_000, "top-level timestamp");
assertEqual(observed.eventType, "cron", "cron eventType");
assertEqual(observed.invocation, true, "cron expression is an invocation");
assertEqual(observed.facts.length, 0, "no empty cron chips");
assertEqual(observed.outcome, null, "cron outcome may be absent");
assertEqual(observed.cpuMs, null, "cron cpu may be absent");

const cronLog = mapLogEvent({
  timestamp: 1_713_283_200_100,
  $metadata: {
    id: "evt_log",
    type: "cf-worker",
    level: "info",
    message: '[games-consumer] run-scheduled ok (status 200): {"ok":true,"hour":16,"fired":[]}',
  },
  $workers: { eventType: "cron", event: { cron: "0 * * * *" } },
});
assert(cronLog, "mapped cron log line");
assertEqual(cronLog.invocation, false, "console.log is not an invocation");
assertEqual(cronLog.facts.length, 0, "log line has no fetch chips");
assert(cronLog.detail && cronLog.detail.includes('"hour": 16'), "pretty-prints json in log message");

const iso = mapLogEvent({
  $metadata: { id: "evt_iso", timestamp: "2024-04-16T16:00:00.000Z", message: "tick" },
});
assert(iso, "mapped iso timestamp");
assertEqual(iso.timestamp, Date.parse("2024-04-16T16:00:00.000Z"), "iso timestamp");

const tail = mapTailInvocation({
  outcome: "ok",
  eventTimestamp: 99,
  logs: [{ level: "info", message: ["hello"] }],
  exceptions: [],
  event: { request: { method: "POST", url: "https://acme.example/job" } },
});
assert(tail, "mapped tail");
assertEqual(tail.message, "hello", "tail log message");
assertEqual(tail.method, "POST", "tail method");
assertEqual(tail.level, "info", "tail level");

const failed = mapTailInvocation({
  outcome: "exception",
  eventTimestamp: 100,
  logs: [],
  exceptions: [{ name: "Error", message: "nope" }],
  event: { request: { method: "GET", url: "https://acme.example/" } },
});
assert(failed, "failed tail");
assertEqual(failed.level, "error", "failed tail is error");

console.log("worker-logs tests passed");
