import {
  browserBindingId,
  bucketStarts,
  buildRuns,
  closeReason,
  endpointSlug,
  epochIso,
  httpTone,
  partitionSessions,
  rangeOf,
  runTypeLabel,
  seriesFrom,
  sessionOf,
  sessionRows,
  windowFor,
} from "./browser.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(browserBindingId("MYBROWSER"), "MYBROWSER", "binding name");
assertEqual(browserBindingId(" my-browser_1 "), "my-browser_1", "trimmed binding");
assertEqual(browserBindingId("../etc"), null, "path id rejected");
assertEqual(browserBindingId("MY BROWSER"), null, "space rejected");
assertEqual(browserBindingId("browser?x=1"), null, "query rejected");
assertEqual(browserBindingId(""), null, "empty rejected");
assertEqual(browserBindingId(12), null, "non-string rejected");

assertEqual(rangeOf("7d"), "7d", "7d range");
assertEqual(rangeOf("30d"), "30d", "30d range");
assertEqual(rangeOf("90d"), "24h", "unknown range falls back");
assertEqual(rangeOf(undefined), "24h", "missing range falls back");

assertEqual(epochIso(1_763_000_000), "2025-11-13T02:13:20.000Z", "epoch seconds");
assertEqual(epochIso(1_763_000_000_000), "2025-11-13T02:13:20.000Z", "epoch milliseconds");
assertEqual(epochIso(0), null, "zero is not a time");
assertEqual(epochIso(undefined), null, "missing is not a time");

const running = sessionOf({ sessionId: "a91f3c2e", startTime: 1_763_000_000 });
assert(running, "open session parsed");
assertEqual(running.id, "a91f3c2e", "session id");
assertEqual(running.startedAt, "2025-11-13T02:13:20.000Z", "start time");
assertEqual(running.endedAt, null, "no end time");
assertEqual(running.closeReasonText, null, "no close reason");
assertEqual(sessionOf({ startTime: 1_763_000_000 }), null, "session without id dropped");

const closed = sessionOf({
  sessionId: "77e10b3f",
  startTime: 1_763_000_000,
  endTime: 1_763_000_600,
  closeReason: 1,
  closeReasonText: "BrowserIdle",
});
assert(closed, "closed session parsed");
assertEqual(closed.endedAt, "2025-11-13T02:23:20.000Z", "end time");
assertEqual(closed.closeReasonText, "BrowserIdle", "close reason text");

const { open, closed: done } = partitionSessions([
  { id: "b", startedAt: "2025-11-13T10:38:00.000Z", endedAt: null, closeReason: null, closeReasonText: null, devtoolsUrl: null },
  { id: "a", startedAt: "2025-11-13T10:42:00.000Z", endedAt: null, closeReason: null, closeReasonText: null, devtoolsUrl: null },
  { id: "old", startedAt: "2025-11-13T08:00:00.000Z", endedAt: "2025-11-13T08:30:00.000Z", closeReason: 0, closeReasonText: "NormalClosure", devtoolsUrl: null },
  { id: "new", startedAt: "2025-11-13T09:00:00.000Z", endedAt: "2025-11-13T09:30:00.000Z", closeReason: 1, closeReasonText: "BrowserIdle", devtoolsUrl: null },
]);
assertEqual(open.length, 2, "two open sessions");
assertEqual(open[0]?.id, "b", "open sorted oldest first");
assertEqual(open[1]?.id, "a", "open sorted oldest last");
assertEqual(done.length, 2, "two closed sessions");
assertEqual(done[0]?.id, "new", "closed sorted newest first");

assertEqual(sessionRows([{ sessionId: "x" }]).length, 1, "bare array body");
assertEqual(sessionRows({ result: [{ sessionId: "x" }] }).length, 1, "result envelope body");
assertEqual(sessionRows(null).length, 0, "null body");

const end = new Date("2026-11-13T18:20:00.000Z");
assertEqual(bucketStarts("24h", end).length, 24, "24 hourly buckets");
assertEqual(bucketStarts("24h", end)[23], "2026-11-13T18:00:00.000Z", "last hour bucket");
assertEqual(bucketStarts("24h", end)[0], "2026-11-12T19:00:00.000Z", "first hour bucket");
assertEqual(bucketStarts("7d", end).length, 7, "7 daily buckets");
assertEqual(bucketStarts("7d", end)[6], "2026-11-13T00:00:00.000Z", "last day bucket");
assertEqual(bucketStarts("30d", end).length, 30, "30 daily buckets");

const hourly = windowFor("24h", end);
assertEqual(hourly.hourly, true, "24h is hourly");
assertEqual(windowFor("7d", end).hourly, false, "7d is daily");
assertEqual(windowFor("24h", end).start.toISOString(), "2026-11-12T18:20:00.000Z", "24h window start");

const starts = bucketStarts("24h", end);
const series = seriesFrom(
  [
    { count: 3, dimensions: { datetimeHour: "2026-11-13T18:00:00Z" } },
    { count: 2, dimensions: { datetimeHour: "2026-11-13T17:30:00Z" } },
    { count: 9, dimensions: { datetimeHour: "2026-11-13T17:00:00Z" } },
    { count: 5, dimensions: { datetimeHour: "2026-11-12T19:00:00Z" } },
    { count: 7, dimensions: { datetimeHour: "2026-10-01T19:00:00Z" } },
  ],
  starts,
  true,
  (row) => row.count ?? 0,
);
assertEqual(series.length, 24, "series covers every bucket");
assertEqual(series[23], 3, "current hour");
assertEqual(series[22], 11, "same hour rows summed");
assertEqual(series[0], 5, "oldest hour");
assert(series.slice(1, 22).every((value) => value === 0), "out-of-range and empty buckets are zero");

const dailySeries = seriesFrom(
  [{ count: 4, dimensions: { date: "2026-11-13" } }],
  bucketStarts("7d", end),
  false,
  (row) => row.count ?? 0,
);
assertEqual(dailySeries[6], 4, "daily bucket matched by date");

assertEqual(endpointSlug("/content"), "content", "endpoint slug");
assertEqual(endpointSlug("accessibilityTree"), "accessibilitytree", "endpoint camel case slug");
assertEqual(endpointSlug("/v1/browser-rendering/pdf"), "pdf", "endpoint path slug");
assertEqual(endpointSlug(""), "", "empty endpoint");
assertEqual(runTypeLabel("accessibilitytree"), "Accessibility Tree", "known run label");
assertEqual(runTypeLabel("browser"), "Browser", "session run label");
assertEqual(runTypeLabel("webmcp"), "Webmcp", "unknown run label falls back");

assertEqual(closeReason("NormalClosure").label, "Normal", "normal closure label");
assertEqual(closeReason("NormalClosure").tone, "ok", "normal closure tone");
assertEqual(closeReason("BrowserIdle").tone, "warn", "idle tone");
assertEqual(closeReason("ChromiumChrashed").tone, "fail", "crash tone (schema spelling)");
assertEqual(closeReason("BrowserSessionEvicted").tone, "info", "evicted tone");
assertEqual(closeReason("SomeNewCode").label, "SomeNewCode", "unknown close reason passes through");
assertEqual(closeReason("").label, "Unknown", "empty close reason");

assertEqual(httpTone(200), "ok", "2xx tone");
assertEqual(httpTone(404), "warn", "4xx tone");
assertEqual(httpTone(500), "fail", "5xx tone");
assertEqual(httpTone(null), "info", "missing status tone");

const runs = buildRuns(
  [
    {
      sessionId: "s1",
      browserStartTime: "2026-11-13T10:00:00Z",
      browserEndTime: "2026-11-13T10:02:00Z",
      browserCloseReason: "NormalClosure",
      clientLibrary: "puppeteer",
      scriptName: "pdf-renderer",
    },
    {
      sessionId: "s1",
      browserStartTime: "2026-11-13T10:00:00Z",
      browserEndTime: "2026-11-13T10:02:00Z",
      browserCloseReason: "NormalClosure",
    },
    { sessionId: "", browserStartTime: "2026-11-13T10:00:00Z" },
  ],
  [
    {
      requestId: "r1",
      endpoint: "/screenshot",
      status: 200,
      targetUrl: "https://acme.com",
      requestStartTime: "2026-11-13T11:00:00Z",
      requestEndTime: "2026-11-13T11:00:03Z",
    },
    { requestId: "", endpoint: "/pdf" },
  ],
);
assertEqual(runs.length, 2, "duplicate sessions and empty ids dropped");
assertEqual(runs[0]?.id, "r1", "newest run first");
assertEqual(runs[0]?.label, "Screenshot", "quick action label");
assertEqual(runs[0]?.kind, "quick", "quick action kind");
assertEqual(runs[0]?.durationMs, 3000, "quick action duration");
assertEqual(runs[0]?.tone, "ok", "quick action tone");
assertEqual(runs[1]?.id, "s1", "session run second");
assertEqual(runs[1]?.worker, "pdf-renderer", "session worker");
assertEqual(runs[1]?.durationMs, 120_000, "session duration");
assertEqual(runs[1]?.detail, "puppeteer", "session client library");

console.log("service-routes/browser.test.ts ok");
